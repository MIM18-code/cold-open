// Local Windows speech. Recognition uses the same line protocol as packages/dictation/src/speech.ts.
// Synthesis reads plain text on stdin so a script never becomes a command line or SSML.
using System;
using System.Diagnostics;
using System.Linq;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Speech.Synthesis;
using System.Text;
using System.Web.Script.Serialization;

class Speech {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public class Request {
        public int id { get; set; }
        public string op { get; set; }
        public string path { get; set; }
    }

    static void Reply(object value) {
        Console.WriteLine(Json.Serialize(value));
        Console.Out.Flush();
    }

    static void Recognize(Request request) {
        var started = Stopwatch.StartNew();
        if (SpeechRecognitionEngine.InstalledRecognizers().Count == 0)
            throw new InvalidOperationException("Install speech recognition for your language in Windows Settings, then try again.");
        using (var engine = new SpeechRecognitionEngine()) {
            engine.LoadGrammar(new DictationGrammar());
            if (request.op == "prepare") {
                Reply(new { request.id, ok = true });
                return;
            }
            if (request.op != "transcribe") throw new ArgumentException("Unknown speech operation.");
            engine.SetInputToWaveFile(request.path);
            var text = new StringBuilder();
            RecognitionResult phrase;
            while ((phrase = engine.Recognize(TimeSpan.FromMinutes(6))) != null) {
                text.Append(phrase.Text).Append(' ');
            }
            var seconds = engine.AudioPosition.TotalSeconds;
            engine.SetInputToNull();
            Reply(new { request.id, ok = true, result = new {
                engine = "windows", text = text.ToString().Trim(), words = new object[0],
                audioSeconds = seconds, transcribeMs = started.ElapsedMilliseconds
            }});
        }
    }

    static int Main(string[] args) {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args.Length == 1 && args[0] == "engines") {
                Reply(new { engines = new[] { "windows" } });
            } else if (args.Length == 1 && args[0] == "serve") {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    var request = Json.Deserialize<Request>(line);
                    try { Recognize(request); }
                    catch (Exception e) { Reply(new { request.id, ok = false, error = e.Message }); }
                }
            } else using (var synth = new SpeechSynthesizer()) {
                if (args.Length == 1 && args[0] == "voices") {
                    Reply(synth.GetInstalledVoices().Where(v => v.Enabled).Select(v => new {
                        id = v.VoiceInfo.Name, label = v.VoiceInfo.Name, language = v.VoiceInfo.Culture.Name,
                        tags = new[] { v.VoiceInfo.Gender.ToString().ToLowerInvariant() }
                    }).ToArray());
                } else if (args.Length == 3 && args[0] == "speak") {
                    synth.SelectVoice(args[1]);
                    synth.SetOutputToWaveFile(args[2], new SpeechAudioFormatInfo(24000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
                    synth.Speak(Console.In.ReadToEnd());
                    synth.SetOutputToNull();
                } else return 2;
            }
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
}
