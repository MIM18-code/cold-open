// The Mac's own grammar checker and word tagger, for the Proofread panel. Electron offers the system spell checker but
// neither of these, and a check blocks for milliseconds a line, so it runs here, away from the app. Nothing leaves the
// Mac. packages/engine/src/grammar.ts decides what to show.
//
// One JSON request a line on stdin: {"id": 1, "texts": ["..."]}. One reply a line on stdout:
// {"id": 1, "results": [{"issues": [{"from": 0, "to": 5, "fixes": ["..."]}], "words": [[0, 5, "Noun", "lemma"]]}]}, one
// result for each text. Offsets are in UTF-16 units, as in JavaScript. It exits when stdin closes.
import AppKit
import NaturalLanguage

struct Request: Decodable { let id: Int; let texts: [String] }
struct Issue: Encodable { let from: Int; let to: Int; let fixes: [String] }
struct Word: Encodable {
  let from: Int, to: Int, tag: String, lemma: String
  func encode(to encoder: Encoder) throws {
    var list = encoder.unkeyedContainer()
    try list.encode(from); try list.encode(to); try list.encode(tag); try list.encode(lemma)
  }
}
struct Result: Encodable { let issues: [Issue]; let words: [Word] }
struct Reply: Encodable { let id: Int; let results: [Result] }

let checker = NSSpellChecker.shared
let english = checker.userPreferredLanguages.first { $0 == "en" || $0.hasPrefix("en_") } ?? "en"
checker.automaticallyIdentifiesLanguages = false
_ = checker.setLanguage(english)
let recognizer = NLLanguageRecognizer()
let tagger = NLTagger(tagSchemes: [.lexicalClass, .lemma])

/// A line long enough to tell, and clearly in another language. English rules mean nothing there.
func isForeign(_ text: String) -> Bool {
  guard text.utf16.count >= 20 else { return false }
  recognizer.reset()
  recognizer.processString(text)
  guard let (language, confidence) = recognizer.languageHypotheses(withMaximum: 1).first else { return false }
  return language != .english && confidence > 0.6
}

func words(_ text: String) -> [Word] {
  let all = text.startIndex..<text.endIndex
  var found: [Word] = []
  tagger.string = text
  tagger.setLanguage(.english, range: all)
  tagger.enumerateTags(in: all, unit: .word, scheme: .lexicalClass, options: [.omitWhitespace]) { tag, range in
    let place = NSRange(range, in: text)
    found.append(Word(from: place.location, to: place.location + place.length, tag: tag?.rawValue ?? "",
                      lemma: tagger.tag(at: range.lowerBound, unit: .word, scheme: .lemma).0?.rawValue ?? ""))
    return true
  }
  return found
}

func check(_ text: String) -> Result {
  let length = (text as NSString).length
  if length == 0 || isForeign(text) { return Result(issues: [], words: []) }
  return Result(issues: issues(text, length), words: words(text))
}

func issues(_ text: String, _ length: Int) -> [Issue] {
  // Asked for grammar alone, the checker finds nothing. Spelling comes along and is dropped: it carries no grammar details.
  let types: NSTextCheckingResult.CheckingType = [.grammar, .spelling]
  let found = checker.check(text, range: NSRange(location: 0, length: length), types: types.rawValue,
                            options: nil, inSpellDocumentWithTag: 0, orthography: nil, wordCount: nil)
  return found.flatMap { result in
    (result.grammarDetails ?? []).compactMap { detail in
      guard let range = (detail[NSGrammarRange] as? NSValue)?.rangeValue, range.length > 0 else { return nil }
      let from = result.range.location + range.location
      guard from + range.length <= length else { return nil }
      return Issue(from: from, to: from + range.length, fixes: detail[NSGrammarCorrections] as? [String] ?? [])
    }
  }
}

let encoder = JSONEncoder(), decoder = JSONDecoder()
while let line = readLine() {
  autoreleasepool {
    guard let request = try? decoder.decode(Request.self, from: Data(line.utf8)),
          let reply = try? encoder.encode(Reply(id: request.id, results: request.texts.map(check))) else { return }
    FileHandle.standardOutput.write(reply + Data("\n".utf8))
  }
}
