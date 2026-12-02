import AVFoundation
import ExpoModulesCore
import Speech

public final class LocalSpeechModule: Module {
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var generation = 0
  private var sessionActive = false
  /// The start whose audio-session activation is the live one. Read and written only on `audio`, so a start that
  /// was superseded can release the session it activated without releasing a newer take's.
  private var activeFor: Int?
  /// The newest generation, readable from the audio queue: `generation` belongs to the main thread.
  private let latestLock = NSLock()
  private var latestValue = 0
  private var latest: Int {
    get { latestLock.lock(); defer { latestLock.unlock() }; return latestValue }
    set { latestLock.lock(); latestValue = newValue; latestLock.unlock() }
  }
  private var interruption: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("InklotLocalSpeech")
    Events("result", "ended")
    AsyncFunction("authorize") { () async -> Bool in
      let speech = await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
      }
      guard speech == .authorized else { return false }
      return await withCheckedContinuation { continuation in
        AVAudioSession.sharedInstance().requestRecordPermission { continuation.resume(returning: $0) }
      }
    }
    AsyncFunction("start") { () async throws in
      // setCategory and setActive can block for seconds while CoreAudio starts. On the main thread that
      // deadlocked the first dictation ("Initialize: RPC timeout"), so the session is activated off it.
      // Stop any earlier take first: its deactivation is queued ahead of this activation on the same queue.
      let id = await MainActor.run { () -> Int in self.reset(); return self.generation }
      try await self.activateSession(for: id)
      try await MainActor.run {
        // Cancelled, timed out or replaced while the session was activating: don't turn the microphone on for a
        // take nobody is waiting for, and release the session this start activated unless a newer take has
        // activated it since (the queue is serial, so the check and the release can't interleave with that).
        guard id == self.generation else {
          self.audio.async {
            guard self.activeFor == id else { return }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            self.activeFor = nil
          }
          throw NSError(domain: "Inklot", code: 3, userInfo: [NSLocalizedDescriptionKey: "Dictation was cancelled before it started."])
        }
        self.sessionActive = true
        do { try self.start() } catch { self.reset(); throw error }
      }
    }
    Function("finish") {
      DispatchQueue.main.async { self.finish() }
    }
    Function("cancel") {
      DispatchQueue.main.async { self.reset() }
    }
    OnDestroy { DispatchQueue.main.async { self.reset() } }
  }

  private func start() throws {
    guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable,
          recognizer.supportsOnDeviceRecognition else {
      throw NSError(domain: "Inklot", code: 1, userInfo: [
        NSLocalizedDescriptionKey: "On-device speech is unavailable for this iPhone’s language."
      ])
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    let engine = AVAudioEngine()
    self.engine = engine
    self.request = request
    let node = engine.inputNode
    let format = node.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      reset()
      throw NSError(domain: "Inklot", code: 2, userInfo: [NSLocalizedDescriptionKey: "No microphone available."])
    }
    node.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
    do { try engine.start() } catch { reset(); throw error }
    let id = generation
    // A phone call or Siri takes the microphone without failing the recognizer, so the take would sit on Stop
    // capturing nothing. End it the way a finished take ends; the words heard so far stay in the note.
    interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification,
                                                          object: AVAudioSession.sharedInstance(), queue: .main) { [weak self] note in
      guard let self, id == self.generation,
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
      self.sendEvent("ended", ["error": ""])
      self.reset()
    }
    task = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self, id == self.generation else { return }
        if let result { self.sendEvent("result", ["text": result.bestTranscription.formattedString]) }
        if result?.isFinal == true || error != nil {
          self.sendEvent("ended", ["error": error?.localizedDescription ?? ""])
          self.reset()
        }
      }
    }
  }

  private let audio = DispatchQueue(label: "com.mindinmotion.inklot.speech-session")

  private func activateSession(for id: Int) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      audio.async {
        // A start that was cancelled or replaced before its turn on this queue doesn't activate the session at all,
        // so it can't take over (and later release) the session a newer take is using.
        guard id == self.latest else {
          continuation.resume(throwing: NSError(domain: "Inklot", code: 3, userInfo: [NSLocalizedDescriptionKey: "Dictation was cancelled before it started."]))
          return
        }
        do {
          let session = AVAudioSession.sharedInstance()
          try session.setCategory(.record, mode: .measurement)
          try session.setActive(true)
          self.activeFor = id
          continuation.resume()
        } catch { continuation.resume(throwing: error) }
      }
    }
  }

  private func finish() {
    if let engine, engine.isRunning {
      engine.stop()
      engine.inputNode.removeTap(onBus: 0)
    }
    request?.endAudio()
  }

  private func reset() {
    generation += 1
    latest = generation
    if let interruption {
      NotificationCenter.default.removeObserver(interruption)
      self.interruption = nil
    }
    finish()
    task?.cancel()
    if sessionActive {
      sessionActive = false
      audio.async {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        self.activeFor = nil
      }
    }
    task = nil
    request = nil
    engine = nil
  }
}
