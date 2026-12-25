// The pipeline with a fake speech engine and a fake formatter, plus settings and error messages.
import { omittedStoryWords, proposeTake, shortcutErrors, type Formatter, type Proposal, type SpeechEngine, type Transcript } from "@screenplay/dictation";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { HELPER_RELATIVE, readConfig, resolveHelperPath } from "../src/main/dictation/config.ts";
import { explainError } from "../src/main/dictation/errors.ts";
import { DictationPipeline, modelContext, plainDiagnostic } from "../src/main/dictation/pipeline.ts";
import { autoApplyHold, autoApplySafe, EMPTY_CONTEXT, type ProgressStage, type TakeContext } from "../src/shared/channels/dictation.ts";
import { prepareMessage } from "../src/renderer/features/dictation/store.ts";
import { encodeWav } from "../src/renderer/features/dictation/wav.ts";

const lookup = { repoRoot: "/repo", exists: () => false };
const config = readConfig({}, lookup);
const audio = encodeWav([new Float32Array(16000)]);
const SPOKEN = "Interior kitchen night. Maya stands at the sink. Maya says, I can't do this anymore.";

const proposal: Proposal = {
  elements: [
    { type: "scene_heading", text: "INT. KITCHEN - NIGHT", source_quote: "Interior kitchen night.", uncertainty: "" },
    { type: "action", text: "Maya stands at the sink.", source_quote: "Maya stands at the sink.", uncertainty: "" },
    { type: "character", text: "MAYA", source_quote: "Maya says, I can't do this anymore.", uncertainty: "" },
    { type: "dialogue", text: "I can't do this anymore.", source_quote: "I can't do this anymore.", uncertainty: "" },
  ],
  omissions: [],
  warnings: [],
};

function fakeSpeech(text: string, log: string[] = []): SpeechEngine {
  return {
    name: "fake",
    async prepare() {
      log.push("prepare");
    },
    async transcribe(path): Promise<Transcript> {
      log.push(`transcribe ${existsSync(path) ? "file" : "missing"}`);
      return { engine: "fake", text, words: [], audioSeconds: 1, transcribeMs: 5 };
    },
  };
}

function fakeFormatter(result: Proposal | Error, seen: { transcript?: string; context?: Record<string, unknown> } = {}): Formatter {
  return {
    async format(transcript, context) {
      seen.transcript = transcript;
      seen.context = context;
      if (result instanceof Error) throw result;
      return structuredClone(result);
    },
  };
}

test("an audio take is transcribed, formatted and mapped to engine types", async () => {
  const log: string[] = [];
  const stages: ProgressStage[] = [];
  const seen: { transcript?: string; context?: Record<string, unknown> } = {};
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(SPOKEN, log), formatter: () => fakeFormatter(proposal, seen) });
  const context: TakeContext = { ...EMPTY_CONTEXT, characters: ["MAYA"], currentHeading: "INT. HALL - DAY", referenceText: "earlier" };
  const take = await pipeline.processAudio({ takeId: 7, audio, context }, config, (stage) => stages.push(stage));
  assert.equal(take.takeId, 7);
  assert.equal(take.source, "audio");
  assert.equal(take.engine, "fake");
  assert.equal(take.transcript, SPOKEN);
  assert.deepEqual(take.elements.map((e) => e.type), ["sceneHeading", "action", "character", "dialogue"]);
  assert.deepEqual(take.diagnostics, []);
  assert.equal(take.error, undefined);
  assert.deepEqual(stages, ["saved", "transcribing", "formatting", "done"]);
  assert.deepEqual(log, ["prepare", "transcribe file"]);
  assert.equal(seen.transcript, SPOKEN);
  assert.deepEqual(seen.context, modelContext(context));
  assert.ok(take.timings.totalMs >= take.timings.formatMs);
});

test("a transcript-only take returns what was heard and never calls the formatter", async () => {
  const stages: ProgressStage[] = [];
  const pipeline = new DictationPipeline({
    speech: () => fakeSpeech(`  ${SPOKEN} `),
    formatter: () => { throw new Error("The formatter must not be used."); },
  });
  const take = await pipeline.processAudio({ takeId: 9, audio, context: EMPTY_CONTEXT, transcribeOnly: true }, config, (stage) => stages.push(stage));
  assert.equal(take.transcript, SPOKEN);
  assert.equal(take.source, "audio");
  assert.deepEqual(take.elements, []);
  assert.deepEqual(take.commands, []);
  assert.equal(take.error, undefined);
  assert.deepEqual(stages, ["saved", "transcribing"]);
});

test("the recording is deleted after the helper has read it", async () => {
  // A temp folder of its own: other test runs on the Mac make and remove recordings in the shared one meanwhile.
  const sharedTemp = process.env.TMPDIR, ownTemp = mkdtempSync(join(tmpdir(), "dictation-pipeline-"));
  process.env.TMPDIR = ownTemp;
  try {
    let heardFrom = "";
    const speech: SpeechEngine = { ...fakeSpeech(SPOKEN), transcribe: (path) => { heardFrom = path; return fakeSpeech(SPOKEN).transcribe(path); } };
    const pipeline = new DictationPipeline({ speech: () => speech, formatter: () => fakeFormatter(proposal) });
    await pipeline.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, config);
    assert.ok(heardFrom.startsWith(ownTemp), "the recording was made in the temp folder");
    assert.deepEqual(readdirSync(ownTemp).filter((name) => name.startsWith("screenplay-dictation-")), []);
  } finally {
    if (sharedTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = sharedTemp;
    rmSync(ownTemp, { recursive: true, force: true });
  }
});

test("the speech model loads once", async () => {
  const log: string[] = [];
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(SPOKEN, log), formatter: () => fakeFormatter(proposal) });
  await pipeline.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, config);
  await pipeline.processAudio({ takeId: 2, audio, context: EMPTY_CONTEXT }, config);
  assert.equal(log.filter((entry) => entry === "prepare").length, 1);
});

test("a helper that restarted is prepared again and the take still goes through", async () => {
  let calls = 0;
  const log: string[] = [];
  const flaky: SpeechEngine = {
    name: "flaky",
    async prepare() {
      log.push("prepare");
    },
    async transcribe() {
      if (calls++ === 0) throw new Error("Prepare parakeet first.");
      return { engine: "flaky", text: SPOKEN, words: [], audioSeconds: 1, transcribeMs: 1 };
    },
  };
  const pipeline = new DictationPipeline({ speech: () => flaky, formatter: () => fakeFormatter(proposal) });
  const take = await pipeline.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, config);
  assert.equal(take.transcript, SPOKEN);
  assert.equal(log.length, 2);
});

test("a recording with no speech is an error, not an empty take", async () => {
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech("  "), formatter: () => fakeFormatter(proposal) });
  await assert.rejects(pipeline.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, config), /No speech was found/);
});

test("bytes that are not a WAV file never reach the helper", async () => {
  const log: string[] = [];
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(SPOKEN, log), formatter: () => fakeFormatter(proposal) });
  await assert.rejects(pipeline.processAudio({ takeId: 1, audio: new Uint8Array(500), context: EMPTY_CONTEXT }, config), /not a WAV/);
  assert.deepEqual(log, []);
});

test("a scene with a heading and several lines of dialogue is safe to apply without review", async () => {
  // The real checks, on what the local model returns for an ordinary dictated scene: every cue word ("interior",
  // four "says") is dropped as intended, which raises the omitted-words note. That note must not send the take to review.
  const spoken = "Interior, Maya's bedroom, day. Maya sits on the couch. Tommy walks over. Tommy says, \"Maya, I'm going to get you.\" "
    + "Maya says, \"I'm going to get you first.\" Then they both grab pillows. Tommy says, \"I got you.\" Maya says, \"I got you too.\"";
  const scene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. MAYA'S BEDROOM - DAY", source_quote: "Interior, Maya's bedroom, day.", uncertainty: "" },
      { type: "action", text: "Maya sits on the couch.", source_quote: "Maya sits on the couch.", uncertainty: "" },
      { type: "action", text: "Tommy walks over.", source_quote: "Tommy walks over.", uncertainty: "" },
      { type: "character", text: "TOMMY", source_quote: "Tommy says,", uncertainty: "" },
      { type: "dialogue", text: "Maya, I'm going to get you.", source_quote: "Maya, I'm going to get you.", uncertainty: "" },
      { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
      { type: "dialogue", text: "I'm going to get you first.", source_quote: "I'm going to get you first.", uncertainty: "" },
      { type: "action", text: "Then they both grab pillows.", source_quote: "Then they both grab pillows.", uncertainty: "" },
      { type: "character", text: "TOMMY", source_quote: "Tommy says,", uncertainty: "" },
      { type: "dialogue", text: "I got you.", source_quote: "I got you.", uncertainty: "" },
      { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
      { type: "dialogue", text: "I got you too.", source_quote: "I got you too.", uncertainty: "" },
    ],
    omissions: [], warnings: [],
  };
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(scene) });
  const take = await pipeline.processText({ takeId: 9, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.deepEqual(take.diagnostics.map((d) => [d.code, d.severity]), [["omitted_words", "warning"]]);
  assert.equal(autoApplySafe(take), true);
  // A line the writer never said still stops it.
  const invented: Proposal = { ...scene, elements: [...scene.elements, { type: "action", text: "A dog barks outside.", source_quote: "A dog barks outside.", uncertainty: "" }] };
  const bad = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(invented) })
    .processText({ takeId: 10, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.equal(autoApplySafe(bad), false);
  // Dialogue made of words the word check forgives (pronouns, "and") was dropped: only the note shows it, and the
  // take must still go to review.
  const dropped = "Maya says, You and I. Forever.";
  const lost = await new DictationPipeline({ speech: () => fakeSpeech(dropped), formatter: () => fakeFormatter({
    elements: [
      { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
      { type: "dialogue", text: "Forever.", source_quote: "Forever.", uncertainty: "" },
    ], omissions: [], warnings: [],
  }) }).processText({ takeId: 11, text: dropped, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(lost.diagnostics.map((d) => d.code), ["omitted_words"]);
  assert.deepEqual(lost.autoApplyErrors, ["Some dictated words were omitted: and, i, you"]);
  assert.equal(autoApplySafe(lost), false);
});

const codes = (take: { diagnostics: { code: string }[] }) => take.diagnostics.map((d) => d.code);

test("a heading dictated without a time of day infers one cleanly, while other model notes stay for the writer", async () => {
  const spoken = "Interior, Maya's bedroom. Tommy and Maya come in. Tommy says, Wow that was kind of cool.";
  const scene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. MAYA'S BEDROOM", source_quote: "Interior, Maya's bedroom.", uncertainty: "Time of day not specified." },
      { type: "action", text: "TOMMY and MAYA come in.", source_quote: "Tommy and Maya come in.", uncertainty: "" },
      { type: "character", text: "TOMMY", source_quote: "Tommy says,", uncertainty: "" },
      { type: "dialogue", text: "Wow that was kind of cool.", source_quote: "Wow that was kind of cool.", uncertainty: "" },
    ],
    omissions: [], warnings: ["The scene heading has no time of day."],
  };
  const take = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(scene) })
    .processText({ takeId: 12, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.equal(autoApplyHold(take), null);
  assert.equal(take.elements[0]!.text, "INT. MAYA'S BEDROOM - DAY");
  assert.equal(take.elements[0]!.uncertainty, "");
  assert.deepEqual(take.warnings, []);
  assert.deepEqual(take.diagnostics, []);
  // A non-time remark on the heading still stays.
  const locationScene: Proposal = {
    ...scene,
    elements: scene.elements.map((e) => e.type === "scene_heading" ? { ...e, uncertainty: "Location not specified." } : e),
    warnings: ["The scene heading has no location."],
  };
  const withLocationNote = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(locationScene) })
    .processText({ takeId: 112, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(withLocationNote.autoApplyErrors, []);
  assert.deepEqual(withLocationNote.diagnostics.map((d) => d.code).sort(), ["model_warning", "uncertain"]);
  // A doubt on the cue does not hold the take either.
  const doubted: Proposal = { ...scene, warnings: [], elements: scene.elements.map((e) => ({ ...e, uncertainty: e.type === "character" ? "The speaker may be Maya." : "" })) };
  const guessed = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(doubted) })
    .processText({ takeId: 13, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.equal(autoApplyHold(guessed), null);
  assert.deepEqual(codes(guessed), ["uncertain"]);
  // A cue that contradicts the spoken name is the checks' finding, not the model's doubt. It holds the take.
  const swapped: Proposal = { ...scene, warnings: [], elements: scene.elements.map((e) => ({ ...e, uncertainty: "", text: e.type === "character" ? "MAYA" : e.text })) };
  const held = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(swapped) })
    .processText({ takeId: 14, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.match(autoApplyHold(held) ?? "", /does not match the spoken attribution/);
});

test("a line with no speaker, or a speaker the model took from the scene, formats automatically and is reported", async () => {
  const run = (takeId: number, text: string, scene: Proposal) => new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(scene) })
    .processText({ takeId, text, context: EMPTY_CONTEXT, extractCommands: false }, config);
  // Nobody was named: the formatter is told to write UNKNOWN. The word never spoken is not "added words" here.
  const spoken = "Maya walks in. Says, get out of my house.";
  const nobody: Proposal = { elements: [
    { type: "action", text: "MAYA walks in.", source_quote: "Maya walks in.", uncertainty: "" },
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Get out of my house.", source_quote: "get out of my house.", uncertainty: "" },
  ], omissions: [], warnings: [] };
  const take = await run(20, spoken, nobody);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.equal(autoApplyHold(take), null);
  assert.deepEqual(codes(take), ["unknown_speaker"]);
  // Two lines with no speaker are reported once each, though the message is the same.
  const twice = await run(25, `${spoken} June says, why? Says, because.`, { ...nobody, elements: [...nobody.elements,
    { type: "character", text: "JUNE", source_quote: "June says,", uncertainty: "" },
    { type: "dialogue", text: "Why?", source_quote: "why?", uncertainty: "" },
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Because.", source_quote: "because.", uncertainty: "" }] });
  assert.equal(autoApplyHold(twice), null);
  assert.deepEqual(codes(twice), ["unknown_speaker", "unknown_speaker"]);
  // Two speakerless lines back to back stay separate (UNKNOWN is not one known speaker) and each is reported.
  const backToBack = await run(26, `${spoken} Says, right now.`, { ...nobody, elements: [...nobody.elements,
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Right now.", source_quote: "right now.", uncertainty: "" }] });
  assert.deepEqual(backToBack.autoApplyErrors, []);
  assert.equal(autoApplyHold(backToBack), null);
  assert.deepEqual(codes(backToBack), ["unknown_speaker", "unknown_speaker"]);
  assert.deepEqual(backToBack.elements.map((e) => e.type), ["action", "character", "dialogue", "character", "dialogue"]);
  // A cue with no speaker name ("", "   ", "?", "(V.O.)") becomes UNKNOWN through the real parser too.
  for (const [id, rawCue, expected] of [[21, "", "UNKNOWN"], [27, "   ", "UNKNOWN"], [28, "?", "UNKNOWN"], [29, "(V.O.)", "UNKNOWN (V.O.)"]] as const) {
    const rawJson = JSON.stringify({ ...nobody, elements: nobody.elements.map((e) => e.type === "character" ? { ...e, text: rawCue } : e) });
    const blank = await new DictationPipeline({
      speech: () => fakeSpeech(spoken),
      formatter: () => ({ format: (t, c, s) => proposeTake(async () => rawJson, t, c, s, () => new Error("mismatch")) }),
    }).processText({ takeId: id, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
    assert.deepEqual(blank.autoApplyErrors, []);
    assert.equal(autoApplyHold(blank), null);
    assert.equal(blank.elements[1]!.text, expected);
    assert.deepEqual(codes(blank), ["unknown_speaker"]);
  }
  // A synthesized UNKNOWN cue cannot mask a dropped "unknown" word in the script text.
  const masked = await run(37, "The answer is unknown. Says, go.", { elements: [
    { type: "action", text: "The answer is.", source_quote: "The answer is", uncertainty: "" },
    { type: "character", text: "?", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Go.", source_quote: "go.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.notEqual(autoApplyHold(masked), null);
  assert.match(autoApplyHold(masked) ?? "", /unknown/);
  // A cue with no dialogue after it still holds the take (empty_speech).
  const dangling = await run(38, spoken, { elements: [
    { type: "action", text: "MAYA walks in.", source_quote: "Maya walks in.", uncertainty: "" },
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "No dialogue followed." },
  ], omissions: [], warnings: [] });
  assert.notEqual(autoApplyHold(dangling), null);
  // "She says": the model names the woman in the scene. The name was never spoken in this take, so the line is reported.
  const she = await run(22, "She says, No.", { elements: [
    { type: "character", text: "MAYA", source_quote: "She says,", uncertainty: "" },
    { type: "dialogue", text: "No.", source_quote: "No.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.deepEqual(she.autoApplyErrors, []);
  assert.equal(autoApplyHold(she), null);
  assert.deepEqual(codes(she), ["guessed_speaker"]);
  // A name that was spoken needs no report, and words added to the line itself still hold the take.
  const named = await run(23, "Maya says, No.", { elements: [
    { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
    { type: "dialogue", text: "No.", source_quote: "No.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.deepEqual(codes(named), []);
  const padded = await run(24, "She says, No.", { elements: [
    { type: "character", text: "MAYA", source_quote: "She says,", uncertainty: "" },
    { type: "dialogue", text: "No way.", source_quote: "No.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.notEqual(autoApplyHold(padded), null);
});

test("a cue the model inferred may quote the sentence that names the speaker, across a line in between", async () => {
  // The prompt asks an inferred cue to quote the phrase supporting it. With an action between the name and "she says",
  // that quote starts before the action just placed. It is still in order: it reaches the "she says".
  const text = "Interior, Maya's bedroom, night. Maya sits on the bed with a book. A knock at the door. She says, come in. Tommy opens the door. Tommy says, we need to talk.";
  const scene: Proposal = { elements: [
    { type: "scene_heading", text: "INT. MAYA'S BEDROOM - NIGHT", source_quote: "Interior, Maya's bedroom, night.", uncertainty: "" },
    { type: "action", text: "MAYA sits on the bed with a book.", source_quote: "Maya sits on the bed with a book.", uncertainty: "" },
    { type: "action", text: "A knock at the door.", source_quote: "A knock at the door.", uncertainty: "" },
    { type: "character", text: "MAYA", source_quote: "Maya sits on the bed with a book. A knock at the door. She says, come in.", uncertainty: "" },
    { type: "dialogue", text: "Come in.", source_quote: "come in.", uncertainty: "" },
    { type: "action", text: "TOMMY opens the door.", source_quote: "Tommy opens the door.", uncertainty: "" },
    { type: "character", text: "TOMMY", source_quote: "Tommy says, we need to talk.", uncertainty: "" },
    { type: "dialogue", text: "We need to talk.", source_quote: "we need to talk.", uncertainty: "" },
  ], omissions: [], warnings: [] };
  const run = (takeId: number, proposal: Proposal) => new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(proposal) })
    .processText({ takeId, text, context: EMPTY_CONTEXT, extractCommands: false }, config);
  const take = await run(30, scene);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.equal(autoApplyHold(take), null);
  assert.deepEqual(take.elements.map((e) => e.type), ["sceneHeading", "action", "action", "character", "dialogue", "action", "character", "dialogue"]);
  // A cue whose quote ends before the line just placed is out of order, and so is dialogue moved ahead of its place.
  const early = await run(31, { ...scene, elements: scene.elements.map((e, i) => i === 3 ? { ...e, source_quote: "Maya sits on the bed" } : e) });
  assert.match(autoApplyHold(early) ?? "", /changed the order/);
  const moved = await run(32, { ...scene, elements: [scene.elements[0]!, scene.elements[5]!, scene.elements[1]!, scene.elements[2]!, scene.elements[3]!, scene.elements[4]!, scene.elements[6]!, scene.elements[7]!] });
  assert.match(autoApplyHold(moved) ?? "", /changed the order/);
  // The pronoun a cue replaced is not a lost word. One dropped from a line still is.
  const pair = "Maya glares at Tommy. He says, what? She says, you and I know what.";
  const cues = (line: string): Proposal => ({ elements: [
    { type: "action", text: "MAYA glares at TOMMY.", source_quote: "Maya glares at Tommy.", uncertainty: "" },
    { type: "character", text: "TOMMY", source_quote: "Maya glares at Tommy. He says, what?", uncertainty: "" },
    { type: "dialogue", text: "What?", source_quote: "what?", uncertainty: "" },
    { type: "character", text: "MAYA", source_quote: "She says, you and I know what.", uncertainty: "" },
    { type: "dialogue", text: line, source_quote: "you and I know what.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  const both = (takeId: number, line: string) => new DictationPipeline({ speech: () => fakeSpeech(pair), formatter: () => fakeFormatter(cues(line)) })
    .processText({ takeId, text: pair, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual((await both(33, "You and I know what.")).autoApplyErrors, []);
  assert.notEqual(autoApplyHold(await both(34, "You know what.")), null);
  // A "she says" inside a line that already has its speaker is dialogue. It earns no credit, so a lost "she" still shows.
  assert.deepEqual(omittedStoryWords({ elements: [
    { type: "character", text: "MAYA", source_quote: "Maya says, she says no.", uncertainty: "" },
    { type: "dialogue", text: "She says no.", source_quote: "she says no.", uncertainty: "" },
    { type: "action", text: "Leaves.", source_quote: "She leaves.", uncertainty: "" },
  ], omissions: [], warnings: [] }, "Maya says, she says no. She leaves."), ["she"]);
});

test("a formatting failure keeps the transcript and says what to do", async () => {
  const pipeline = new DictationPipeline({
    speech: () => fakeSpeech(SPOKEN),
    formatter: () => fakeFormatter(new Error("Could not use the local model server: fetch failed")),
  });
  const take = await pipeline.processAudio({ takeId: 1, audio, context: EMPTY_CONTEXT }, config);
  assert.equal(take.transcript, SPOKEN);
  assert.deepEqual(take.elements, []);
  assert.equal(take.needsFormatterSetup, true);
  assert.match(take.error ?? "", /Set up the local formatting model/);
});

test("typed text goes through the same formatting", async () => {
  const seen: { transcript?: string } = {};
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => fakeFormatter(proposal, seen) });
  const take = await pipeline.processText({ takeId: 3, text: `  ${SPOKEN}\n`, context: EMPTY_CONTEXT }, config);
  assert.equal(take.source, "text");
  assert.equal(seen.transcript, SPOKEN);
  assert.equal(take.elements.length, 4);
  await assert.rejects(pipeline.processText({ takeId: 4, text: "  ", context: EMPTY_CONTEXT }, config), /no text/);
});

test("a parenthetical comes back with its brackets and a warning from the checks is a diagnostic", async () => {
  const text = "Tommy says, whispering, get down.";
  const parenthetical: Proposal = {
    elements: [
      { type: "character", text: "TOMMY", source_quote: "Tommy says, whispering, get down.", uncertainty: "" },
      { type: "parenthetical", text: "whispering", source_quote: "whispering,", uncertainty: "" },
      { type: "dialogue", text: "Get down.", source_quote: "get down.", uncertainty: "" },
    ],
    omissions: [], warnings: ["one note"],
  };
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(parenthetical) });
  const take = await pipeline.processText({ takeId: 1, text, context: EMPTY_CONTEXT }, config);
  assert.equal(take.elements[1]!.text, "(whispering)");
  assert.deepEqual(take.warnings, ["one note"]);
});

test("spoken edit commands become suggestions and are not formatted", async () => {
  const seen: { transcript?: string } = {};
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => fakeFormatter(proposal, seen) });
  const take = await pipeline.processText({ takeId: 1, text: `${SPOKEN} Change Maya to Mia everywhere.`, context: EMPTY_CONTEXT }, config);
  assert.equal(seen.transcript, SPOKEN);
  assert.deepEqual(take.commands.map((c) => [c.find, c.replacement, c.scope]), [["Maya", "Mia", "script"]]);
  assert.equal(take.transcript.endsWith("everywhere."), true, "the transcript still shows what was said");
});

test("a take that is only an edit command skips the model entirely", async () => {
  const formatter: Formatter = { format: () => assert.fail("the model should not be asked") };
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => formatter });
  const take = await pipeline.processText({ takeId: 1, text: "Change Bob to Robert everywhere.", context: EMPTY_CONTEXT }, config);
  assert.equal(take.elements.length, 0);
  assert.equal(take.commands.length, 1);
  assert.equal(take.error, undefined);
});

test("a writer can keep the sentence as script text", async () => {
  const seen: { transcript?: string } = {};
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => fakeFormatter(proposal, seen) });
  const text = "Replace the battery with a new one.";
  const take = await pipeline.processText({ takeId: 1, text, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.equal(take.commands.length, 0);
  assert.equal(seen.transcript, text);
});

test("settings default to Writers Block's model and are read from the settings store", () => {
  assert.equal(config.engine, "parakeet");
  assert.equal(config.formatter.provider, "ollama");
  assert.equal(config.formatter.endpoint, "http://127.0.0.1:11434");
  assert.equal(config.formatter.model, "qwen3.5:4b");
  assert.equal(config.formatter.localServerConfirmed, true);
  const custom = readConfig({
    "dictation.engine": "whisper", "dictation.model": " gemma4:e4b ", "dictation.provider": "compatible", "dictation.localConfirmed": false,
    "dictation.endpoint": "http://127.0.0.1:1234/v1", "dictation.engine.bogus": 1,
  }, lookup);
  assert.equal(custom.engine, "whisper");
  assert.equal(custom.formatter.model, "gemma4:e4b");
  assert.equal(custom.formatter.provider, "compatible");
  assert.equal(custom.formatter.localServerConfirmed, false);
  assert.equal(readConfig({ "dictation.engine": "nope" }, lookup).engine, "parakeet");
});

test("the helper is found next to the checkout, then in the main checkout of a worktree", () => {
  const built = (path: string) => path === `/Users/me/App/${HELPER_RELATIVE}`;
  const here = resolveHelperPath("", { repoRoot: "/Users/me/App", exists: built });
  assert.equal(here, `/Users/me/App/${HELPER_RELATIVE}`);
  const worktree = resolveHelperPath("", { repoRoot: "/Users/me/App/.claude/worktrees/w1", exists: built });
  assert.equal(worktree, `/Users/me/App/${HELPER_RELATIVE}`);
  const env = resolveHelperPath("", { repoRoot: "/Users/me/App", exists: () => true, env: { SCREENPLAY_SPEECH_HELPER: "/opt/helper" } });
  assert.equal(env, "/opt/helper");
  const packaged = resolveHelperPath("", { repoRoot: "/x", resourcesPath: "/App/Resources", exists: (path) => path === "/App/Resources/speech-helper" });
  assert.equal(packaged, "/App/Resources/speech-helper");
});

test("a path from Settings is used as given, even when it is wrong", () => {
  assert.equal(resolveHelperPath("/nowhere/helper", { repoRoot: "/Users/me/App", exists: () => true }), "/nowhere/helper");
  assert.equal(resolveHelperPath("", { repoRoot: "/nothing", exists: () => false }), `/nothing/${HELPER_RELATIVE}`);
});

test("failures say what to do", () => {
  assert.match(explainError(new Error("Speech helper could not start: spawn /x ENOENT"), config), /Settings > Dictation & Voices, or reinstall Cold Open/);
  assert.match(explainError(new Error("Parakeet Core ML weights are not downloaded. Run `speech-helper download --engine parakeet` once."), config), /Download it in the Dictate panel or Settings > Dictation/);
  assert.match(explainError(new Error("Local model server returned HTTP 404. No cloud fallback was used. model 'qwen3.5:4b' not found"), config), /Set up the local formatting model/);
  assert.match(explainError(new Error("Could not use the local model server: fetch failed"), config), /Set up the local formatting model/);
  assert.match(explainError(new Error("Could not use the local model server: The operation was aborted due to timeout"), config), /did not answer in time/);
  assert.equal(explainError(new Error("Something else."), config), "Something else.");
});

test("text formatting exposes strict auto-apply checks without rewriting spoken commands", async () => {
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => fakeFormatter(proposal) });
  const take = await pipeline.processText({ takeId: 99, text: SPOKEN, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.deepEqual(take.commands, []);
});

test("text-format cancellation propagates to the formatter and rejects the response", async () => {
  let signalSeen: AbortSignal | undefined;
  const controller = new AbortController();
  const pipeline = new DictationPipeline({ speech: () => fakeSpeech(""), formatter: () => ({
    async format(_text, _context, signal) {
      signalSeen = signal;
      controller.abort();
      return structuredClone(proposal);
    },
  }) });
  await assert.rejects(pipeline.processText({ takeId: 100, text: SPOKEN, context: EMPTY_CONTEXT }, config, () => {}, controller.signal));
  assert.equal(signalSeen, controller.signal);
});

test("source checks reach the writer in plain words, keeping the line number", () => {
  assert.equal(plainDiagnostic("Element 2: source_quote must be an exact substring of current_transcript."),
    "Line 2 isn't in your original text. Check the wording.");
  assert.equal(plainDiagnostic("Omission 1: source_quote is not in current_transcript."),
    "Removed-words note 1 quotes words that aren't in your original text.");
  assert.equal(plainDiagnostic("Character cue has no dialogue."), "Character cue has no dialogue.");
  // A model can echo the repair prompt into its own warnings.
  assert.equal(plainDiagnostic("Fixed: Element 1: source_quote must be an exact substring of current_transcript."),
    "Fixed: Line 1 isn't in your original text. Check the wording.");
});

test("prepareMessage reports the active cloud provider instead of claiming a local model loaded", () => {
  assert.equal(
    prepareMessage({ engine: "parakeet", speechMs: 500, formattedBy: { where: "cloud", provider: "chatgpt", name: "ChatGPT" } }),
    "Speech engine ready in 0.5 seconds. Formatting uses ChatGPT.",
  );
  assert.equal(
    prepareMessage({ engine: "parakeet", speechMs: 500, formattedBy: { where: "local", model: "qwen3.5:4b" } }),
    "Speech engine ready in 0.5 seconds. The formatting model is loaded.",
  );
  assert.equal(
    prepareMessage({ engine: "parakeet", speechMs: 500, modelWarning: "Start Ollama" }),
    "Speech engine ready in 0.5 seconds. The formatting model is not ready: Start Ollama",
  );
});

test("Passage 1 with bare 'Says,' dialogue quotes and mid-sentence action filler formats cleanly", async () => {
  const run = (takeId: number, text: string, scene: Proposal, context: TakeContext = EMPTY_CONTEXT) =>
    new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(scene) })
      .processText({ takeId, text, context, extractCommands: false }, config);

  const passage1 = "Um, interior, Maya's bedroom. Uh, Maya sits on the bed. Says, get out of my house. Says, right now.";
  const scene1: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. MAYA'S BEDROOM", source_quote: "Um, interior, Maya's bedroom.", uncertainty: "Time of day not specified." },
      { type: "action", text: "MAYA sits on the bed.", source_quote: "Uh, Maya sits on the bed.", uncertainty: "" },
      { type: "character", text: "UNKNOWN", source_quote: "Says, get out of my house.", uncertainty: "" },
      { type: "dialogue", text: "Get out of my house.", source_quote: "Says, get out of my house.", uncertainty: "" },
      { type: "character", text: "UNKNOWN", source_quote: "Says, right now.", uncertainty: "" },
      { type: "dialogue", text: "Right now.", source_quote: "Says, right now.", uncertainty: "" },
    ],
    omissions: [],
    warnings: ["The scene heading has no time of day."],
  };
  const take = await run(201, passage1, scene1);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.equal(autoApplyHold(take), null);
  assert.deepEqual(take.elements.map((e) => [e.type, e.text]), [
    ["sceneHeading", "INT. MAYA'S BEDROOM - DAY"],
    ["action", "MAYA sits on the bed."],
    ["character", "UNKNOWN"],
    ["dialogue", "Get out of my house."],
    ["character", "UNKNOWN"],
    ["dialogue", "Right now."],
  ]);
  assert.deepEqual(codes(take).filter((code) => code === "unknown_speaker").length, 2);

  // Mid-sentence filler ("Maya, uh, sits on the bed.") also passes when removed, while dropping a real word still holds.
  const midFillerText = "Um, interior, Maya's bedroom. Maya, uh, sits on the bed. Says, get out of my house. Says, right now.";
  const midFillerScene: Proposal = {
    ...scene1,
    elements: scene1.elements.map((e) => e.type === "action" ? { ...e, source_quote: "Maya, uh, sits on the bed." } : e),
  };
  const midFillerTake = await run(202, midFillerText, midFillerScene);
  assert.deepEqual(midFillerTake.autoApplyErrors, []);
  assert.equal(autoApplyHold(midFillerTake), null);
  assert.equal(midFillerTake.elements[0]!.text, "INT. MAYA'S BEDROOM - DAY");
  assert.equal(midFillerTake.elements[1]!.text, "MAYA sits on the bed.");

  const droppedWordScene: Proposal = {
    ...midFillerScene,
    elements: midFillerScene.elements.map((e) => e.type === "action" ? { ...e, text: "MAYA sits on bed." } : e),
  };
  const droppedTake = await run(203, midFillerText, droppedWordScene);
  assert.notEqual(autoApplyHold(droppedTake), null);

  // Merged dialogue quoting two bare "Says," sentences (as local qwen3.5:4b emits on Passage 1) passes cleanly.
  const mergedP1Scene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. MAYA'S BEDROOM", source_quote: "Um, interior, Maya's bedroom.", uncertainty: "" },
      { type: "action", text: "MAYA sits on the bed.", source_quote: "Uh, Maya sits on the bed.", uncertainty: "" },
      { type: "character", text: "MAYA", source_quote: "Says, get out of my house. Says, right now.", uncertainty: "" },
      { type: "dialogue", text: "Get out of my house. Right now.", source_quote: "Says, get out of my house. Says, right now.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const mergedP1Take = await run(206, passage1, mergedP1Scene);
  assert.deepEqual(mergedP1Take.autoApplyErrors, []);
  assert.equal(autoApplyHold(mergedP1Take), null);
  assert.equal(mergedP1Take.elements[3]!.text, "Get out of my house. Right now.");

  // Strict Writers Block parity mode (notesBlock: true) remains unchanged.
  assert.ok(shortcutErrors(midFillerScene, midFillerText).length > 0);
  assert.ok(shortcutErrors(mergedP1Scene, passage1).length > 0);
});

test("dialogue quoting pronoun speech tags under a resolved cue passes cleanly", async () => {
  const text = "Maya looks up. She says, come in. Tommy nods. And he said, thanks.";
  const scene: Proposal = {
    elements: [
      { type: "action", text: "MAYA looks up.", source_quote: "Maya looks up.", uncertainty: "" },
      { type: "character", text: "MAYA", source_quote: "She says, come in.", uncertainty: "" },
      { type: "dialogue", text: "Come in.", source_quote: "She says, come in.", uncertainty: "" },
      { type: "action", text: "TOMMY nods.", source_quote: "Tommy nods.", uncertainty: "" },
      { type: "character", text: "TOMMY", source_quote: "And he said, thanks.", uncertainty: "" },
      { type: "dialogue", text: "Thanks.", source_quote: "And he said, thanks.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const take = await new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(scene) })
    .processText({ takeId: 204, text, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.deepEqual(take.autoApplyErrors, []);
  assert.equal(autoApplyHold(take), null);
  assert.deepEqual(take.elements.map((e) => [e.type, e.text]), [
    ["action", "MAYA looks up."],
    ["character", "MAYA"],
    ["dialogue", "Come in."],
    ["action", "TOMMY nods."],
    ["character", "TOMMY"],
    ["dialogue", "Thanks."],
  ]);

  // Changing an actual word after "She says," still holds the take.
  const altered: Proposal = {
    ...scene,
    elements: scene.elements.map((e, i) => i === 2 ? { ...e, text: "Come here." } : e),
  };
  const held = await new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(altered) })
    .processText({ takeId: 205, text, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.notEqual(autoApplyHold(held), null);
});

test("missing scene heading time of day infers from current heading, earlier heading, scene cues, or DAY default", async () => {
  const run = (takeId: number, text: string, scene: Proposal, context: TakeContext = EMPTY_CONTEXT) =>
    new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(scene) })
      .processText({ takeId, text, context, extractCommands: false }, config);

  // 1. Carries NIGHT from context.currentHeading.
  const hallwayText = "Interior, hallway. Maya steps outside.";
  const hallwayScene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. HALLWAY", source_quote: "Interior, hallway.", uncertainty: "Time of day not specified." },
      { type: "action", text: "MAYA steps outside.", source_quote: "Maya steps outside.", uncertainty: "" },
    ],
    omissions: [],
    warnings: ["The scene heading has no time of day."],
  };
  const fromContext = await run(210, hallwayText, hallwayScene, { ...EMPTY_CONTEXT, currentHeading: "INT. MAYA'S BEDROOM - NIGHT" });
  assert.deepEqual(fromContext.autoApplyErrors, []);
  assert.equal(autoApplyHold(fromContext), null);
  assert.equal(fromContext.elements[0]!.text, "INT. HALLWAY - NIGHT");
  assert.deepEqual(fromContext.diagnostics, []);
  assert.deepEqual(fromContext.warnings, []);

  // 2. Carries from an earlier heading in the same take (overriding currentHeading).
  const multiText = "Interior, kitchen, dusk. Maya checks the lock. Interior, hallway. She listens.";
  const multiScene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. KITCHEN - DUSK", source_quote: "Interior, kitchen, dusk.", uncertainty: "" },
      { type: "action", text: "MAYA checks the lock.", source_quote: "Maya checks the lock.", uncertainty: "" },
      { type: "scene_heading", text: "INT. HALLWAY", source_quote: "Interior, hallway.", uncertainty: "Missing time of day." },
      { type: "action", text: "She listens.", source_quote: "She listens.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const fromEarlier = await run(211, multiText, multiScene, { ...EMPTY_CONTEXT, currentHeading: "INT. BEDROOM - MORNING" });
  assert.deepEqual(fromEarlier.autoApplyErrors, []);
  assert.equal(autoApplyHold(fromEarlier), null);
  assert.equal(fromEarlier.elements[0]!.text, "INT. KITCHEN - DUSK");
  assert.equal(fromEarlier.elements[2]!.text, "INT. HALLWAY - DUSK");
  assert.equal(fromEarlier.elements[2]!.uncertainty, "");

  // 3. Infers NIGHT from "midnight" when no prior heading exists (plus other time cues).
  for (const [id, cue, expected] of [
    [212, "The clock strikes midnight.", "NIGHT"],
    [213, "Light breaks at sunrise.", "DAWN"],
    [214, "She pours coffee over breakfast.", "MORNING"],
    [215, "Orange light fades at sunset.", "DUSK"],
    [216, "They sit down for dinner.", "EVENING"],
    [217, "It is a quiet afternoon.", "AFTERNOON"],
  ] as const) {
    const text = `Interior, hallway. ${cue}`;
    const cueScene: Proposal = {
      elements: [
        { type: "scene_heading", text: "INT. HALLWAY", source_quote: "Interior, hallway.", uncertainty: "Time of day not specified." },
        { type: "action", text: cue, source_quote: cue, uncertainty: "" },
      ],
      omissions: [],
      warnings: [],
    };
    const inferred = await run(id, text, cueScene);
    assert.deepEqual(inferred.autoApplyErrors, []);
    assert.equal(autoApplyHold(inferred), null);
    assert.equal(inferred.elements[0]!.text, `INT. HALLWAY - ${expected}`);
  }

  // 4. Defaults to DAY on a blank script with no cues.
  const blankHeading = await run(218, "Interior, hallway.", {
    elements: [{ type: "scene_heading", text: "INT. HALLWAY", source_quote: "Interior, hallway.", uncertainty: "" }],
    omissions: [],
    warnings: [],
  });
  assert.deepEqual(blankHeading.autoApplyErrors, []);
  assert.equal(autoApplyHold(blankHeading), null);
  assert.equal(blankHeading.elements[0]!.text, "INT. HALLWAY - DAY");

  // 5. Never overwrites an explicitly spoken time of day.
  const explicitText = "Interior, hallway, morning. Maya yawns.";
  const explicitScene: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. HALLWAY - MORNING", source_quote: "Interior, hallway, morning.", uncertainty: "" },
      { type: "action", text: "MAYA yawns.", source_quote: "Maya yawns.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const keptExplicit = await run(219, explicitText, explicitScene, { ...EMPTY_CONTEXT, currentHeading: "INT. BEDROOM - NIGHT" });
  assert.deepEqual(keptExplicit.autoApplyErrors, []);
  assert.equal(autoApplyHold(keptExplicit), null);
  assert.equal(keptExplicit.elements[0]!.text, "INT. HALLWAY - MORNING");

  // 6. A later scene's NIGHT does not bleed backwards into an earlier scene with no cues.
  const twoScenesText = "Interior, kitchen. Maya pours water. Exterior, yard, night. Rain falls.";
  const twoScenes: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. KITCHEN", source_quote: "Interior, kitchen.", uncertainty: "" },
      { type: "action", text: "MAYA pours water.", source_quote: "Maya pours water.", uncertainty: "" },
      { type: "scene_heading", text: "EXT. YARD - NIGHT", source_quote: "Exterior, yard, night.", uncertainty: "" },
      { type: "action", text: "Rain falls.", source_quote: "Rain falls.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const noBleed = await run(220, twoScenesText, twoScenes);
  assert.deepEqual(noBleed.autoApplyErrors, []);
  assert.equal(autoApplyHold(noBleed), null);
  assert.equal(noBleed.elements[0]!.text, "INT. KITCHEN - DAY");
  assert.equal(noBleed.elements[2]!.text, "EXT. YARD - NIGHT");

  // 7. A compound remark mentioning another concern alongside missing time of day is kept.
  const compoundScene: Proposal = {
    ...hallwayScene,
    elements: hallwayScene.elements.map((e) => e.type === "scene_heading"
      ? { ...e, uncertainty: "Time of day not specified and location is unclear." }
      : e),
    warnings: ["Time of day not specified and location is unclear."],
  };
  const compound = await run(221, hallwayText, compoundScene);
  assert.equal(compound.elements[0]!.text, "INT. HALLWAY - DAY");
  assert.equal(compound.elements[0]!.uncertainty, "Time of day not specified and location is unclear.");
  assert.deepEqual(compound.warnings, ["Time of day not specified and location is unclear."]);

  // 8. When the source heading omits a time of day, context NIGHT overrides a model-guessed DAY suffix.
  const guessedDayScene: Proposal = {
    elements: [{ type: "scene_heading", text: "INT. HALLWAY - DAY", source_quote: "Interior, hallway.", uncertainty: "" }],
    omissions: [],
    warnings: [],
  };
  const contextWins = await run(222, "Interior, hallway.", guessedDayScene, { ...EMPTY_CONTEXT, currentHeading: "INT. BEDROOM - NIGHT" });
  assert.deepEqual(contextWins.autoApplyErrors, []);
  assert.equal(autoApplyHold(contextWins), null);
  assert.equal(contextWins.elements[0]!.text, "INT. HALLWAY - NIGHT");

  // 9. When the writer explicitly spoke a time of day and the model dropped the suffix, restore the spoken time instead of context.
  const droppedSpokenTime: Proposal = {
    elements: [
      { type: "scene_heading", text: "INT. HALLWAY", source_quote: "Interior, hallway, morning.", uncertainty: "" },
      { type: "action", text: "MAYA yawns.", source_quote: "Maya yawns.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const restoredSpoken = await run(223, explicitText, droppedSpokenTime, { ...EMPTY_CONTEXT, currentHeading: "INT. BEDROOM - NIGHT" });
  assert.deepEqual(restoredSpoken.autoApplyErrors, []);
  assert.equal(autoApplyHold(restoredSpoken), null);
  assert.equal(restoredSpoken.elements[0]!.text, "INT. HALLWAY - MORNING");

  // 10. Swapped explicit heading times still hold, and a model-guessed NIGHT never seeds its own cue.
  const swappedText = "Interior, hallway, morning. Maya yawns. Interior, kitchen, night. Tommy sits.";
  const swapped = await run(226, swappedText, {
    elements: [
      { type: "scene_heading", text: "INT. HALLWAY - NIGHT", source_quote: "Interior, hallway, morning.", uncertainty: "" },
      { type: "action", text: "MAYA yawns.", source_quote: "Maya yawns.", uncertainty: "" },
      { type: "scene_heading", text: "INT. KITCHEN - MORNING", source_quote: "Interior, kitchen, night.", uncertainty: "" },
      { type: "action", text: "TOMMY sits.", source_quote: "Tommy sits.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  });
  assert.notEqual(autoApplyHold(swapped), null);

  const guessedNightMulti = await run(227, "Interior, hallway. Maya walks. Interior, kitchen. Tommy sits.", {
    elements: [
      { type: "scene_heading", text: "INT. HALLWAY - NIGHT", source_quote: "Interior, hallway.", uncertainty: "" },
      { type: "action", text: "MAYA walks.", source_quote: "Maya walks.", uncertainty: "" },
      { type: "scene_heading", text: "INT. KITCHEN", source_quote: "Interior, kitchen.", uncertainty: "" },
      { type: "action", text: "TOMMY sits.", source_quote: "Tommy sits.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  });
  assert.equal(guessedNightMulti.elements[0]!.text, "INT. HALLWAY - DAY");
  assert.equal(guessedNightMulti.elements[2]!.text, "INT. KITCHEN - DAY");
});

test("speech-tag stripping requires attribution punctuation and credits merged 'And says,' tags", async () => {
  const run = (takeId: number, text: string, scene: Proposal) =>
    new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter(scene) })
      .processText({ takeId, text, context: EMPTY_CONTEXT, extractCommands: false }, config);

  // Spoken "Says who?" under a named cue must hold if "Says" is dropped.
  const saysWhoText = "Tommy says, says who?";
  const saysWhoHeld = await run(224, saysWhoText, {
    elements: [
      { type: "character", text: "TOMMY", source_quote: "Tommy says, says who?", uncertainty: "" },
      { type: "dialogue", text: "Who?", source_quote: "says who?", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  });
  assert.notEqual(autoApplyHold(saysWhoHeld), null);

  // Quoted speech under an explicitly named cue ("Tommy says, She said, Go.") must hold if "She said," is dropped.
  const quotedSpeech = await run(228, 'Tommy says, "She said, \'Go.\'"', {
    elements: [
      { type: "character", text: "TOMMY", source_quote: 'Tommy says, "She said, \'Go.\'"', uncertainty: "" },
      { type: "dialogue", text: "Go.", source_quote: "She said, 'Go.'", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  });
  assert.notEqual(autoApplyHold(quotedSpeech), null);

  // Internal reported speech under an explicitly named cue must also hold and never earn omission credit.
  const internalReportedText = "Tommy says, I asked around. They say, go away.";
  const internalReportedScene: Proposal = {
    elements: [
      { type: "character", text: "TOMMY", source_quote: "Tommy says, I asked around.", uncertainty: "" },
      { type: "dialogue", text: "I asked around. Go away.", source_quote: "I asked around. They say, go away.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  };
  const internalReported = await run(229, internalReportedText, internalReportedScene);
  assert.notEqual(autoApplyHold(internalReported), null);
  assert.deepEqual(omittedStoryWords(internalReportedScene, internalReportedText), ["they"]);

  // Merged "Says, come in. And says, take a seat." passes even when omitted_words triggers.
  const mergedAndText = "Interior, kitchen, day. Says, come in. And says, take a seat.";
  const mergedAnd = await run(225, mergedAndText, {
    elements: [
      { type: "scene_heading", text: "INT. KITCHEN - DAY", source_quote: "Interior, kitchen, day.", uncertainty: "" },
      { type: "character", text: "UNKNOWN", source_quote: "Says, come in. And says, take a seat.", uncertainty: "" },
      { type: "dialogue", text: "Come in. Take a seat.", source_quote: "Says, come in. And says, take a seat.", uncertainty: "" },
    ],
    omissions: [],
    warnings: [],
  });
  assert.deepEqual(mergedAnd.autoApplyErrors, []);
  assert.equal(autoApplyHold(mergedAnd), null);
  assert.equal(mergedAnd.elements[2]!.text, "Come in. Take a seat.");
});

type Part = [Proposal["elements"][number]["type"], string, string?];
/** One take whose model answer is `parts`: type, text, and the quote when it differs from the text. */
async function takeOf(text: string, parts: Part[], context: Partial<TakeContext> = {}) {
  const elements = parts.map(([type, line, quote]) => ({ type, text: line, source_quote: quote ?? line, uncertainty: "" }));
  const take = await new DictationPipeline({ speech: () => fakeSpeech(text), formatter: () => fakeFormatter({ elements, omissions: [], warnings: [] }) })
    .processText({ takeId: 1, text, context: { ...EMPTY_CONTEXT, ...context }, extractCommands: false }, config);
  return { hold: autoApplyHold(take), rows: take.elements.map((e) => [e.type, e.text]) };
}

test("a heading keeps to its place when the model quotes the whole sentence for it", async () => {
  const day = { currentHeading: "INT. GARAGE - DAY" };
  const text = "Exterior garage: Nadia steps out into the freezing winter night.", action = "Nadia steps out into the freezing winter night.";
  const heading: Part = ["scene_heading", "EXT. GARAGE - NIGHT", text];
  const right = { hold: null, rows: [["sceneHeading", "EXT. GARAGE - NIGHT"], ["action", action]] };
  assert.deepEqual(await takeOf(text, [heading, ["action", action]], day), right);
  assert.deepEqual((await takeOf(text, [heading, ["action", action, text]], day)).rows, right.rows);
  assert.deepEqual(await takeOf(text, [heading], day), right, "the model gave the sentence to the heading only");
  assert.deepEqual((await takeOf("Exterior garage Nadia says hello.",
    [["scene_heading", "EXT. GARAGE", "Exterior garage Nadia says hello."], ["character", "NADIA", "Nadia says hello."], ["dialogue", "Hello.", "hello."]])).rows,
    [["sceneHeading", "EXT. GARAGE - DAY"], ["character", "NADIA"], ["dialogue", "Hello."]]);
  const early = "Exterior marina: Luis drags a canoe down to the water before dawn.", drags = "Luis drags a canoe down to the water before dawn.";
  assert.deepEqual(await takeOf(early, [["scene_heading", "EXT. MARINA - BEFORE DAWN", early], ["action", drags]], day),
    { hold: null, rows: [["sceneHeading", "EXT. MARINA - DAWN"], ["action", drags]] });
  // The time spoken before the colon.
  const timed = "Exterior garage, night: Nadia steps out into the cold.";
  assert.deepEqual(await takeOf(timed, [["scene_heading", "EXT. GARAGE - NIGHT", timed]], day),
    { hold: null, rows: [["sceneHeading", "EXT. GARAGE - NIGHT"], ["action", "Nadia steps out into the cold."]] });
  // The sentence came back in two parts, so it isn't added again.
  const two = "Exterior garage: Nadia steps out into the cold and Paul follows her.";
  assert.deepEqual((await takeOf(two, [["scene_heading", "EXT. GARAGE", two], ["action", "Nadia steps out into the cold", "Nadia steps out into the cold"], ["action", "and Paul follows her."]], day)).rows,
    [["sceneHeading", "EXT. GARAGE - DAY"], ["action", "Nadia steps out into the cold"], ["action", "and Paul follows her."]]);
});

test("a heading keeps every word of its place", async () => {
  const headingOf = async (text: string, parts: Part[]) => (await takeOf(text, parts, { currentHeading: "INT. HOUSE - DAY" })).rows.map(([, line]) => line);
  assert.deepEqual(await headingOf("Exterior river bank. River bank grass sways.", [["scene_heading", "EXT. RIVER BANK", "Exterior river bank."], ["action", "River bank grass sways."]]),
    ["EXT. RIVER BANK - DAY", "River bank grass sways."]);
  assert.deepEqual(await headingOf("Interior office of Detective Ruiz. She says sit down.",
    [["scene_heading", "INT. OFFICE OF DETECTIVE RUIZ", "Interior office of Detective Ruiz."], ["character", "DETECTIVE RUIZ", "She says sit down."], ["dialogue", "Sit down.", "sit down."]]),
    ["INT. OFFICE OF DETECTIVE RUIZ - DAY", "DETECTIVE RUIZ", "Sit down."]);
  assert.deepEqual(await headingOf("Interior hotel: the big rooftop bar, night. Nadia waits.",
    [["scene_heading", "INT. HOTEL - NIGHT", "Interior hotel: the big rooftop bar, night."], ["action", "Nadia waits."]]), ["INT. HOTEL: THE BIG ROOFTOP BAR - NIGHT", "Nadia waits."]);
  // A quote of two sentences was never read as a heading, so the model's own words stand.
  const both = "Exterior garage night and Nadia steps out. Paul follows.";
  assert.deepEqual(await headingOf(both, [["scene_heading", "EXT. GARAGE - NIGHT", both], ["action", "Nadia steps out. Paul follows."]]),
    ["EXT. GARAGE - NIGHT", "Nadia steps out. Paul follows."]);
});

test("the rest of a speech that the model took for action goes back to the speaker", async () => {
  assert.deepEqual(await takeOf("Ruth says wait. Come closer to me. I want to see this. Ruth kneels. Paul says it's late. I told you. Paul says go.", [
    ["character", "RUTH", "Ruth says wait."], ["dialogue", "Wait.", "wait."], ["action", "Come closer to me. I want to see this."], ["action", "Ruth kneels."],
    ["character", "PAUL", "Paul says it's late."], ["dialogue", "It's late.", "it's late."], ["action", "I told you."], ["character", "PAUL", "Paul says go."], ["dialogue", "Go.", "go."],
  ]), { hold: null, rows: [["character", "RUTH"], ["dialogue", "Wait. Come closer to me. I want to see this."], ["action", "RUTH kneels."],
    ["character", "PAUL"], ["dialogue", "It's late. I told you. Go."]] });
});

test("orders continue a speech, but a character performing the action stays in the action", async () => {
  const speech: Part[] = [["character", "FRANK", "Frank says you're late."], ["dialogue", "You're late.", "you're late."]];
  const start = "Frank says you're late. ";
  for (const orders of [["Sit down and eat."], ["Close the door.", "Sit down and eat."], ["Stand by the window. Don't move."]]) {
    const said = orders.join(" ");
    const take = await takeOf(start + said + " He slides her a plate.", [
      ...speech, ...orders.map((line): Part => ["action", line]),
      ["character", "FRANK", "He slides her a plate."], ["action", "Slides her a plate.", "slides her a plate."],
    ]);
    assert.deepEqual(take, { hold: null, rows: [["character", "FRANK"], ["dialogue", "You're late. " + said], ["action", "He slides her a plate."]] });
  }
  const named = await takeOf(start + "Maya sets the table.", [...speech, ["character", "MAYA", "Maya sets the table."], ["action", "Sets the table.", "sets the table."]]);
  assert.deepEqual(named.rows.at(-1), ["action", "Maya sets the table."]);
  const order: Part = ["action", "Sit down and eat."];
  assert.deepEqual((await takeOf(start.trim() + "\nSit down and eat.", [...speech, order])).rows.at(-1), order);
  assert.deepEqual((await takeOf(start + "Sit down and eat now.", [...speech, ["action", "Sit down and eat.", "Sit down and eat now."]])).rows.at(-1), order);
  assert.deepEqual((await takeOf("Sit down and eat.", [order])).rows, [order]);
  assert.deepEqual((await takeOf(start + "We see a boat drift past.", [...speech, ["transition", "We see a boat drift past."]])).rows.at(-1),
    ["action", "We see a boat drift past."]);
});

test("narration after a speech stays action, even when it holds a word like 'you' or 'I'", async () => {
  const context = { characters: ["RUTH", "PAUL", "MAYA CHEN"], introduced: ["RUTH", "PAUL", "MAYA CHEN"] };
  for (const action of [
    "Ruth looks at you and smiles.", "We see a boat drift past.", "You can hear a pin drop.", "It's so quiet you could hear a pin drop.", "A sign reads keep out of my yard.",
    "Close on the door.", "Open on a diner.", "Hold on the empty room.", "Cut to the kitchen.", "Sit down. Headlights sweep over you.",
    "Sit down and Paul walks in.", "Get out is written on the door.", "Stand by the window. The curtain moves.",
    "The dog runs to the gate I mean the fence.", "The lamp goes out.", "The mine entrance collapses.", "He steps on a land mine.", "Two F.B.I. agents burst in.",
    "He flashes his I.D.", "Trucks barrel down I-95.", "She slides him a thank you card.", "Paul leans in and whispers, I know what you did.", "She walks up and asks, are you okay?",
    "We see you waiting by the door.", "We follow you inside.", "His hand covers my mouth.", "She takes my hand.", "He's right behind you.", "They follow you out.", "Paul's hand covers my mouth.",
    "Paul turns. He has the kind of face you forget.", "Chen has the kind of face you forget.", "The lights cut out. Did you hear that?",
    "Its headlights sweep over you.", "Headlights sweep over you.", "Rain hits your face.", "World War I planes roar overhead.", "Mark I tanks roll past.", "I-95 is jammed.", "I.D. cards spill out.", "The lights cut out. I can't see.",
  ]) {
    const take = await takeOf(`Ruth says wait. ${action}`, [["character", "RUTH", "Ruth says wait."], ["dialogue", "Wait.", "wait."], ["action", action]], context);
    assert.deepEqual(take.rows, [["character", "RUTH"], ["dialogue", "Wait."], ["action", action]], action);
  }
  const speech: Part[] = [["character", "RUTH", "Ruth says wait."], ["dialogue", "Wait.", "wait."]];
  // Words were left out of the action, or it is on a line of its own.
  assert.deepEqual((await takeOf("Ruth says wait. Um, I can't hear you.", [...speech, ["action", "I can't hear you.", "Um, I can't hear you."]])).rows[2], ["action", "I can't hear you."]);
  assert.deepEqual((await takeOf("Ruth says wait.\nI can't hear you.", [...speech, ["action", "I can't hear you."]])).rows[2], ["action", "I can't hear you."]);
});
