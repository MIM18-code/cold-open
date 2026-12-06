// The pipeline with a fake speech engine and a fake formatter, plus settings and error messages.
import { omittedStoryWords, proposeTake, type Formatter, type Proposal, type SpeechEngine, type Transcript } from "@screenplay/dictation";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { HELPER_RELATIVE, readConfig, resolveHelperPath } from "../src/main/dictation/config.ts";
import { explainError } from "../src/main/dictation/errors.ts";
import { DictationPipeline, modelContext, plainDiagnostic } from "../src/main/dictation/pipeline.ts";
import { autoApplyHold, autoApplySafe, EMPTY_CONTEXT, withCheckNotes, type ProgressStage, type TakeContext } from "../src/shared/channels/dictation.ts";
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

test("a heading dictated without a time of day formats automatically, with the model's note kept for the writer", async () => {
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
  assert.deepEqual(take.diagnostics.map((d) => d.code).sort(), ["model_warning", "uncertain"]);
  assert.equal(autoApplyHold(take), null);
  assert.deepEqual(withCheckNotes(take).elements.slice(0, 2).map((e) => [e.type, e.text]),
    [["sceneHeading", "INT. MAYA'S BEDROOM"], ["note", "CHECK: Time of day not specified."]]);
  // Of two model remarks on one point the fuller one stays. A remark about something else is a second point.
  const notes = (warning: string) => withCheckNotes({ ...take, diagnostics: take.diagnostics.map((d) => d.code === "model_warning" ? { ...d, message: warning } : d) }).elements[1]!.text;
  assert.equal(notes("The bedroom heading does not specify a time of day."), "CHECK: The bedroom heading does not specify a time of day.");
  assert.equal(notes("Location not specified."), "CHECK: Time of day not specified. Location not specified.");
  // A doubt on the cue is a note too: the scene is formatted and the writer is told to check the speaker.
  const doubted: Proposal = { ...scene, warnings: [], elements: scene.elements.map((e) => ({ ...e, uncertainty: e.type === "character" ? "The speaker may be Maya." : "" })) };
  const guessed = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(doubted) })
    .processText({ takeId: 13, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.equal(autoApplyHold(guessed), null);
  assert.deepEqual(withCheckNotes(guessed).elements.map((e) => e.type), ["sceneHeading", "action", "note", "character", "dialogue"]);
  // A cue that contradicts the spoken name is the checks' finding, not the model's doubt. It holds the take.
  const swapped: Proposal = { ...scene, warnings: [], elements: scene.elements.map((e) => ({ ...e, uncertainty: "", text: e.type === "character" ? "MAYA" : e.text })) };
  const held = await new DictationPipeline({ speech: () => fakeSpeech(spoken), formatter: () => fakeFormatter(swapped) })
    .processText({ takeId: 14, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
  assert.match(autoApplyHold(held) ?? "", /does not match the spoken attribution/);
});

test("a line with no speaker, or a speaker the model took from the scene, formats automatically and is marked", async () => {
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
  const marked = withCheckNotes(take);
  assert.equal(marked.marked, 1);
  assert.deepEqual(marked.elements.map((e) => [e.type, e.text]), [["action", "MAYA walks in."],
    ["note", "CHECK: This line has no speaker. Put the character's name in the cue."], ["character", "UNKNOWN"], ["dialogue", "Get out of my house."]]);
  // Two lines with no speaker get a mark each, though the message is the same.
  const twice = await run(25, `${spoken} June says, why? Says, because.`, { ...nobody, elements: [...nobody.elements,
    { type: "character", text: "JUNE", source_quote: "June says,", uncertainty: "" },
    { type: "dialogue", text: "Why?", source_quote: "why?", uncertainty: "" },
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Because.", source_quote: "because.", uncertainty: "" }] });
  assert.equal(autoApplyHold(twice), null);
  assert.equal(withCheckNotes(twice).marked, 2);
  assert.deepEqual(withCheckNotes(twice).elements.map((e) => e.type),
    ["action", "note", "character", "dialogue", "character", "dialogue", "note", "character", "dialogue"]);
  // Two speakerless lines back to back stay separate (UNKNOWN is not one known speaker) and each gets its own CHECK note.
  const backToBack = await run(26, `${spoken} Says, right now.`, { ...nobody, elements: [...nobody.elements,
    { type: "character", text: "UNKNOWN", source_quote: "Says,", uncertainty: "" },
    { type: "dialogue", text: "Right now.", source_quote: "right now.", uncertainty: "" }] });
  assert.deepEqual(backToBack.autoApplyErrors, []);
  assert.equal(autoApplyHold(backToBack), null);
  assert.equal(withCheckNotes(backToBack).marked, 2);
  assert.deepEqual(withCheckNotes(backToBack).elements.map((e) => [e.type, e.text]), [
    ["action", "MAYA walks in."],
    ["note", "CHECK: This line has no speaker. Put the character's name in the cue."],
    ["character", "UNKNOWN"], ["dialogue", "Get out of my house."],
    ["note", "CHECK: This line has no speaker. Put the character's name in the cue."],
    ["character", "UNKNOWN"], ["dialogue", "Right now."],
  ]);
  // A cue with no speaker name ("", "   ", "?", "(V.O.)") becomes UNKNOWN with a CHECK note through the real parser too.
  for (const [id, rawCue, expected] of [[21, "", "UNKNOWN"], [27, "   ", "UNKNOWN"], [28, "?", "UNKNOWN"], [29, "(V.O.)", "UNKNOWN (V.O.)"]] as const) {
    const rawJson = JSON.stringify({ ...nobody, elements: nobody.elements.map((e) => e.type === "character" ? { ...e, text: rawCue } : e) });
    const blank = await new DictationPipeline({
      speech: () => fakeSpeech(spoken),
      formatter: () => ({ format: (t, c, s) => proposeTake(async () => rawJson, t, c, s, () => new Error("mismatch")) }),
    }).processText({ takeId: id, text: spoken, context: EMPTY_CONTEXT, extractCommands: false }, config);
    assert.deepEqual(blank.autoApplyErrors, []);
    assert.equal(autoApplyHold(blank), null);
    assert.equal(blank.elements[1]!.text, expected);
    assert.equal(withCheckNotes(blank).marked, 1);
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
  // A routine model remark about removing dictation filler needs no CHECK note; a remark with another concern stays.
  const withFiller = await run(35, spoken, { ...nobody, warnings: ["Removed the writer's dictation filler: Um, Uh."] });
  assert.equal(withCheckNotes(withFiller).marked, 1);
  assert.doesNotMatch(withCheckNotes(withFiller).elements.map((e) => e.text).join("\n"), /filler/i);
  for (const [id, warning] of [
    [36, "Unclear whether 'um' is dictation filler or dialogue."],
    [39, "Removed the writer's dictation filler: um, but check whether the next line is Maya's."],
    [40, `Removed filler: ${Array(40).fill("hmm").join(", ")}, but check the speaker.`],
  ] as const) {
    const started = performance.now();
    const withConcern = await run(id, spoken, { ...nobody, warnings: [warning] });
    const checked = withCheckNotes(withConcern);
    assert.ok(performance.now() - started < 200, "filler check stays linear on long repeated lists");
    assert.equal(checked.marked, 2);
    assert.match(checked.elements[0]!.text, /um|hmm/);
  }
  // "She says": the model names the woman in the scene. The name was never spoken in this take, so the line is marked.
  const she = await run(22, "She says, No.", { elements: [
    { type: "character", text: "MAYA", source_quote: "She says,", uncertainty: "" },
    { type: "dialogue", text: "No.", source_quote: "No.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.deepEqual(she.autoApplyErrors, []);
  assert.equal(autoApplyHold(she), null);
  assert.deepEqual(withCheckNotes(she).elements.map((e) => [e.type, e.text]),
    [["note", "CHECK: You didn't name the speaker here. Check that MAYA is right."], ["character", "MAYA"], ["dialogue", "No."]]);
  // A name that was spoken needs no mark, and words added to the line itself still hold the take.
  const named = await run(23, "Maya says, No.", { elements: [
    { type: "character", text: "MAYA", source_quote: "Maya says,", uncertainty: "" },
    { type: "dialogue", text: "No.", source_quote: "No.", uncertainty: "" },
  ], omissions: [], warnings: [] });
  assert.equal(withCheckNotes(named).marked, 0);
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
  assert.match(explainError(new Error("Speech helper could not start: spawn /x ENOENT"), config), /Settings > Dictation, or reinstall Cold Open/);
  assert.match(explainError(new Error("Parakeet Core ML weights are not downloaded. Run `speech-helper download --engine parakeet` once."), config), /Settings > Dictation and choose Prepare engine/);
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
    "Line 2 isn't in what you said. Check it against the transcript.");
  assert.equal(plainDiagnostic("Omission 1: source_quote is not in current_transcript."),
    "Removed-words note 1 quotes words that aren't in what you said.");
  assert.equal(plainDiagnostic("Character cue has no dialogue."), "Character cue has no dialogue.");
  // A model can echo the repair prompt into its own warnings.
  assert.equal(plainDiagnostic("Fixed: Element 1: source_quote must be an exact substring of current_transcript."),
    "Fixed: Line 1 isn't in what you said. Check it against the transcript.");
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
