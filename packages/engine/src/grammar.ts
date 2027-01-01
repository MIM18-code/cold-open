// Grammar without a model. The Mac's own checker and word tagger (native/grammar-helper) read a paragraph; this decides
// what a screenwriter should see and adds checks for the slips that checker misses. Action is written in the present
// tense and gets everything. Characters break grammar on purpose, so dialogue gets only what an audience can't hear,
// such as their for they're.
import type { Paragraph } from "./model.ts";
import { type Finding, checkedText, findingContext, findingId } from "./proofread.ts";

export interface GrammarReading {
  /** The Mac checker's findings. */
  issues: readonly { from: number; to: number; fixes: readonly string[] }[];
  /** Every word and punctuation mark: from, to, part of speech, dictionary form. */
  words: readonly (readonly [number, number, string, string])[];
}

interface Word { text: string; low: string; tag: string; lemma: string; from: number; to: number }

const set = (words: string) => new Set(words.split(/\s+/));

/** What the checker reads: one character for one character, so its offsets fit the paragraph's. Inline notes are blank. */
export const grammarText = (paragraph: Paragraph): string => checkedText(paragraph).replace(/[\n\u0001]/g, " ");

const SPOKEN = new Set<string>(["dialogue", "parenthetical", "lyrics"]);
export const hasGrammar = (paragraph: Paragraph): boolean => paragraph.type === "action" || paragraph.type === "general" || SPOKEN.has(paragraph.type);

// Words that sound the same, or near enough that only the page shows the difference.
const SOUND_ALIKE = [
  "your you're", "their there they're", "its it's", "whose who's", "then than", "to too two", "weather whether", "passed past", "hear here",
  "were we're where", "affect effect", "accept except", "brake break", "peak peek", "loose lose", "by buy bye", "know no", "knew new", "write right",
  "threw through", "wait weight", "waist waste", "week weak", "meet meat", "piece peace", "plain plane", "principal principle", "quiet quite",
  "sight site cite", "steal steel", "wear where", "which witch", "of have", "lets let's", "aloud allowed", "bare bear", "desert dessert", "lead led", "heal heel",
].map(set);
/** Whether two lower-case words sound the same, or near enough that only the page shows the difference. */
export const soundsAlike = (a: string, b: string) => SOUND_ALIKE.some((group) => group.has(a) && group.has(b));

/** A lookup with nothing inherited: "constructor" is a word like any other. */
const table = (entries: Record<string, string>): Record<string, string> => Object.assign(Object.create(null) as Record<string, string>, entries);

export const PARTICIPLE: Record<string, string> = table({
  went: "gone", ran: "run", broke: "broken", drew: "drawn", took: "taken", wrote: "written", saw: "seen", ate: "eaten", did: "done", gave: "given",
  came: "come", began: "begun", drank: "drunk", sang: "sung", sank: "sunk", swam: "swum", rang: "rung", spoke: "spoken", stole: "stolen", froze: "frozen",
  chose: "chosen", wore: "worn", tore: "torn", shook: "shaken", threw: "thrown", knew: "known", grew: "grown", flew: "flown", blew: "blown",
  drove: "driven", rode: "ridden", rose: "risen", fell: "fallen", forgot: "forgotten", became: "become", hid: "hidden",
});
// Spelled the same in the past tense, or not a main verb: "She shut the door" is not a slip for "shuts".
const NO_S = set("can could may might must shall should will would ought let cut put hit set shut read spread cost hurt quit split burst bet cast rid shed slit thrust wed beat need dare used be been lit bid lay bound found wound ground");
const IRREGULAR_S: Record<string, string> = table({ have: "has", do: "does", go: "goes", be: "is" });
const withS = (verb: string) => IRREGULAR_S[verb] ?? (/(?:s|x|z|ch|sh)$/.test(verb) ? `${verb}es` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ies` : `${verb}s`);

// Verbs common in action. The tagger takes "Two detectives stands over the body" for a list of nouns; these it can't talk us out of.
const ACTION_VERBS = set(`appear approach argue arrive ask bang bark beg bend blink blow bob bolt bounce bow break breathe burn burst buzz carry catch charge chase chat
  circle clap clatter climb cling clutch collapse come cough cower crack crash crawl creak creep cringe crouch cry dance dangle dart dash descend dim disappear dive drag dress
  drift drink drip drive drop eat embrace emerge enter erupt exit explode eye face fade fall fidget fight file fill flash flicker flinch float flood flutter fly follow freeze frown gallop
  gasp gather gaze giggle glance glare gleam glint glow grab grin grip groan growl hang head hear hesitate hide hold hover howl huddle hug hurry idle jog join jump keep kick kiss kneel knock
  land laugh launch lead lean leap leave lie lift linger listen loom lurch march meet moan move mumble nap nod open pace pack pant park pass pause peek peer perch play plunge point pour pull push
  race rain raise rattle reach reappear recoil reflect relax remain rest retreat return ride ring rise roar roll run rush salute scatter scramble scream scurry settle shake share shatter shift shine shiver
  shout shove shrug shudder shuffle sigh sing sink sit skid slam sleep slide slip slow slump smash smile smirk smoke snap sneak snore soar sob spark speak speed spill spin splash sprawl sprint sprint
  sputter squeal squint stagger stand stare start stop storm straddle straighten streak stream stretch stride stroll struggle stumble surge surround swallow sway sweep swim swing take talk tap tear tense tick tiptoe toast topple toss
  tower trail tremble trot trudge tumble turn twitch vanish wait wake walk wander watch wave weave weep whirl whisper whistle wink work wrestle yawn yell`);
const COLLECTIVE = set("crowd crew team couple pair family police staff band gang group audience rest half majority number lot mob squad choir jury press public cast handful flock herd trio duo class army others few people cattle deer fish sheep series");
/** Verbs the tagger often takes for nouns, and which seldom are after another noun: "The car sputter to life". */
const SELDOM_NOUNS = set(`appear collapse crawl creep cling dangle dart descend disappear drift drip emerge enter erupt explode fade flicker flutter gallop glow hover kneel lean leap linger loom lurch
  plunge remain settle shatter shiver slam slide smell spill sprawl sputter stagger stretch stumble sway swing tremble trickle tumble vanish wail weave`);
const NO_APOSTROPHE: Record<string, string> = table({
  thats: "that's", theres: "there's", whos: "who's", heres: "here's", whats: "what's", wheres: "where's", hows: "how's", youre: "you're", theyre: "they're", youve: "you've", weve: "we've",
  youll: "you'll", theyll: "they'll", dont: "don't", doesnt: "doesn't", didnt: "didn't", isnt: "isn't", wasnt: "wasn't", arent: "aren't", werent: "weren't", couldnt: "couldn't", wouldnt: "wouldn't",
  shouldnt: "shouldn't", havent: "haven't", hasnt: "hasn't", hadnt: "hadn't", cant: "can't", im: "I'm", ive: "I've", childrens: "children's", mens: "men's", womens: "women's", nobodys: "nobody's", somebodys: "somebody's", everyones: "everyone's", someones: "someone's",
});
const MANY = set("two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty hundred both several many few these those");
const PLURALS = set("men women children people feet teeth mice geese police");
const IRREGULAR_PLURAL = table({ person: "people", foot: "feet", tooth: "teeth", mouse: "mice", goose: "geese", wolf: "wolves", thief: "thieves", knife: "knives", life: "lives", half: "halves", leaf: "leaves", loaf: "loaves", shelf: "shelves", calf: "calves", elf: "elves" });
/** The plural of a noun: boys, women, housewives. */
const plural = (noun: string) => IRREGULAR_PLURAL[noun] ?? (/man$/.test(noun) && !/(?:hu|ger|ro|sha|talis|otto)man$/.test(noun) ? noun.replace(/man$/, "men")
  : /child$/.test(noun) ? `${noun}ren` : /wife$/.test(noun) ? noun.replace(/fe$/, "ves") : withS(noun));
const ONE_OF = set("each neither either none one any");
const PLURAL_PRONOUN = set("they we you"), SINGLE_PRONOUN = set("he she it");
// "Your late." The Mac's checker needs a longer sentence than that. Words that end a sentence after "you're", "it's" or
// "they're" and that nobody owns: "Your safe.", "your dead" and "your leaving" can all be right.
const STATES = set(`late early wrong crazy beautiful alone okay ok fine drunk fired kidding lying bleeding welcome right insane scared tired hungry pregnant alive ready
  busy gone here done finished serious disgusting pathetic ridiculous adorable gorgeous married divorced jealous freezing joking awake asleep famous rich lucky`);
const ITS_STATES = set("late early over okay ok fine dead gone here done finished cold hot dark true raining snowing freezing working broken locked empty alive ready crazy ridiculous beautiful happening starting perfect complicated impossible");
const SAID = set("that if think know say says said guess hope swear figured heard");
const ANYBODY = set("nobody somebody everybody anybody someone everyone anyone");
const AFTER_BREAK = set("and but then as while when because until before after so");
const STAGE_VERB = /^(?:stand|sit|enter|exit|walk|run|wait|watch|look|stare|turn|talk|argue|fight|laugh|dance|kiss|climb|drive|ride|race|rush|cross|step|move|share|work|sleep|play|drink)$/;
const DETERMINER = set("the a an his her their its my our your this that another every each");
// Owners a screenwriter writes about. "The detectives car" is a slip; "the sports car" and "the sales desk" are not.
const PEOPLE = set(`detective lawyer waiter waitress boss driver guard cop kid girl boy man woman mother father grandmother grandfather sister brother doctor nurse teacher soldier captain officer
  stranger bartender killer neighbor sheriff judge priest king queen pilot gangster robber thief manager landlord victim suspect witness singer dancer actor director student professor coach player
  husband wife son daughter uncle aunt cousin friend partner bride groom baby child hunter farmer fisherman cowboy clerk cashier janitor butler maid reporter agent hotel car truck house building`);
const SHARED_ROOM = set("room rooms bathroom restroom locker lockers team club dorm school league entrance quarters choir union");
const UNITS = set("dollars bucks cents miles feet inches yards pounds minutes hours seconds days weeks months years percent degrees points");

const irregularPlural = (word: Word) => PLURALS.has(word.low) || /[a-z]{2}men$/.test(word.low);
const isPlural = (word: Word) => irregularPlural(word) || word.tag === "Noun" && /[^s']s$/.test(word.low) && word.lemma !== "" && word.lemma.toLowerCase() !== word.low;
const isOne = (word: Word) => word.tag === "Noun" && !isPlural(word) && !COLLECTIVE.has(word.low) && !/s$/.test(word.low);
const isName = (word: Word) => /^\p{Lu}[\p{Ll}]/u.test(word.text) && (word.tag === "Noun" || word.tag === "OtherWord");

/** The verb a word is a third-person form of ("stands" gives "stand"), or "". */
function thirdPerson(word: Word): string {
  if (word.low === "is" || word.low === "was" || word.low === "has" || word.low === "does") return word.low;
  if (!/[^s']s$/.test(word.low)) return "";
  const options = [word.low.slice(0, -1), word.low.replace(/ies$/, "y"), word.low.replace(/es$/, "")];
  const known = options.find((verb) => ACTION_VERBS.has(verb) && withS(verb) === word.low);
  if (known) return known;
  const lemma = word.lemma.toLowerCase();
  return word.tag === "Verb" && withS(lemma) === word.low ? lemma : "";
}
const PLURAL_FORM: Record<string, string> = table({ is: "are", was: "were", has: "have", does: "do" });

/** A present-tense verb missing its -s. */
const bareVerb = (word: Word) => word.tag === "Verb" && /^[a-z]+$/.test(word.text) && word.lemma.toLowerCase() === word.low && !NO_S.has(word.low) && !/(?:ed|ing)$/.test(word.low);

const VOWEL_SOUND = /^(?:[aeio]|u(?!ni(?!n|m)|s[aeiu]|t[aei]|ku|rin|biq)|hour|honest|hono|heir)/;
const wantsAn = (word: string) => VOWEL_SOUND.test(word) && !/^(?:eu|ewe|one\b|once|ouija)/.test(word);

/** The engine's own checks for action, and the few that are safe in dialogue. */
function ownFindings(words: readonly Word[], text: string, spoken: boolean, names: ReadonlySet<string>) {
  const out: { rule: string; from: number; to: number; fixes: string[] }[] = [];
  const add = (rule: string, from: number, to: number, ...fixes: string[]) => {
    const was = text.slice(from, to), up = /^\p{Lu}/u.test(was) && was !== "I";
    out.push({ rule, from, to, fixes: fixes.map((fix) => up ? fix[0]!.toUpperCase() + fix.slice(1) : fix) });
  };
  const at = (i: number): Word | undefined => words[i];
  const clauseHasVerb = (end: number) => { for (let j = end - 1; j >= 0 && !/^[.?!]+$/.test(words[j]!.text); j--) if (words[j]!.tag === "Verb" && !/ed$/.test(words[j]!.low)) return true; return false; };
  const isStop = (word: Word | undefined) => !word || /^[^\p{L}\p{N}]+$/u.test(word.text);

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!, next = at(i + 1), after = at(i + 2), before = at(i - 1);
    // could of -> could have
    if (/^(?:could|should|would|must|might)$/.test(word.low) && next?.low === "of" && after?.low !== "course") add("of-have", next.from, next.to, "have");
    // her's -> hers
    if (/^(?:her|their|your|our)$/.test(word.low) && next?.text.match(/^['’]s$/) && next.from === word.to && isStop(after)) add("possessive", word.from, next.to, `${word.low}s`);
    // "Im Wald": German, not "I'm".
    if (NO_APOSTROPHE[word.low] && !(word.low === "im" && /^\p{Lu}/u.test(next?.text ?? "")) && word.text !== word.text.toUpperCase() && !/^['’]/.test(next?.text ?? "")) add("apostrophe", word.from, word.to, NO_APOSTROPHE[word.low]!);
    if (word.text === "Ill" && next && /^(?:be|go|get|have|take|tell|call|do|see|give|make|find|just|never|let|show|kill|wait|come|bring|meet)$/.test(next.low)) add("apostrophe", word.from, word.to, "I'll");
    // A dog barks barks
    if (!spoken && next && word.low === next.low && /^[a-z]{3,}$/.test(word.text) && /^[a-z]+$/.test(next.text) && !/^(?:that|had|very|really|way|far|many|much|long|ever|bye|knock|ring|beep|tap|click|tick|thump|bang|boom|drip)$/.test(word.low) && !isStop(next)) add("repeat", word.from, next.to, word.text);
    // each another -> each other
    if (word.low === "each" && next && (next.low === "another" || next.low === "the" && after?.low === "other")) add("other", word.from, (next.low === "another" ? next : after!).to, "each other");
    if (word.low === "in" && next?.low === "front" && after && DETERMINER.has(after.low)) add("other", next.from, next.to, "front of");
    // Whose there? -> Who's there?
    if (word.low === "whose" && next && /^(?:there|that|this|next|coming|going|asking|calling|been|gonna|in|on|with|at|the|a)$/.test(next.low)) add("sound-alike", word.from, word.to, "who's");
    // Your late. -> You're. "No, your right": left and right are also sides.
    if (/^(?:your|its|their)$/.test(word.low) && next && (word.low === "its" ? ITS_STATES : STATES).has(next.low) && (isStop(before) || AFTER_BREAK.has(before!.low) || SAID.has(before!.low))
      && (!after || /^(?:[.?!…;—–]|--)/.test(after.text) || after.text === "," && /^\p{Lu}/u.test(at(i + 3)?.text ?? "")) && !(next.low === "right" && (before?.text === "," || /\b(?:left|side|hand)\b/i.test(text))))
      add("sound-alike", word.from, word.to, { your: "you're", its: "it's", their: "they're" }[word.low]!);
    if (word.low === "over" && next?.low === "hear" && isStop(after)) add("sound-alike", next.from, next.to, "here");
    if (word.low === "peak" && next && /^(?:at|through|inside|into|around|over|out|under|behind)$/.test(next.low) && before && /^(?:to|a|they|we|and)$/.test(before.low)) add("sound-alike", word.from, word.to, "peek");
    if (word.low === "break" && before && /^(?:the|a)$/.test(before.low) && (next && /^(?:pedal|pedals|light|lights)$/.test(next.low) || /^(?:slams?|hits?|pumps?|stomps?|releases?)$/.test(at(i - 2)?.low ?? ""))) add("sound-alike", word.from, word.to, "brake");
    if (/^looses?$/.test(word.low) && before && /^(?:to|he|she|they|we|you|i|will|can't|cannot|gonna|don't|n't|never)$/.test(before.low) && next && (/^(?:Determiner|Pronoun)$/.test(next.tag) || /^(?:control|consciousness|interest|hope|track|sight|patience|everything)$/.test(next.low)))
      add("sound-alike", word.from, word.to, word.low === "loose" && /^(?:he|she)$/.test(before.low) ? "loses" : word.low.replace("oo", "o"));
    // watches there shadows -> their
    if (word.low === "there" && before && (before.tag === "Verb" && !/^(?:is|are|was|were|be|go|goes|get|gets)$/.test(before.low) || /^(?:with|of|by|into|behind|while)$/.test(before.low)) && next?.tag === "Noun" && /^[a-z]/.test(next.text) && next.from === word.to + 1)
      add("sound-alike", word.from, word.to, "their");
    if (spoken && word.low === "lets" && (isStop(before)) && next && /^(?:go|get|just|not|see|do|eat|play|try|talk|start|move|say|make|take|keep|hope|call|find)$/.test(next.low)) add("sound-alike", word.from, word.to, "let's");
    // Mikes truck -> Mike's, for the names in this script
    if (/^\p{Lu}[\p{Ll}]+s$/u.test(word.text) && names.has(word.low.slice(0, -1)) && !names.has(word.low) && !/^(?:the|two|both)$/.test(before?.low ?? "") && next && /^(?:Noun|Adjective)$/.test(next.tag) && /^[a-z]/.test(next.text))
      add("possessive", word.from, word.to, `${word.text.slice(0, -1)}'s`);
    if (spoken) continue;

    // a old truck -> an
    if ((word.low === "a" && word.text !== "A" || word.text === "A" && isStop(before) || word.low === "an") && next && /^[a-z]{2,}$/.test(next.text) && next.from === word.to + 1 && wantsAn(next.low) !== (word.low === "an"))
      add("article", word.from, word.to, word.low === "an" ? "a" : "an");
    // has went -> gone
    if (/^(?:has|have|had|'ve)$/.test(word.low)) {
      const verb = next && /^(?:not|n't|never|already|just|also)$/.test(next.low) ? after : next;
      if (verb && PARTICIPLE[verb.low] && verb.tag !== "Noun") add("verb-form", verb.from, verb.to, PARTICIPLE[verb.low]!);
    }
    // for the bartender to sees -> see
    if (word.low === "to" && next?.tag === "Verb" && /^[a-z]+s$/.test(next.text) && thirdPerson(next) && !/^(?:is|was|has|does)$/.test(next.low)) add("verb-form", next.from, next.to, thirdPerson(next));
    // a thermos that don't close; a bartender who wipe down the glass
    if (/^(?:that|who|which)$/.test(word.low) && before && isOne(before) && next) {
      if (next.low === "do" && /^n['’]t$/.test(after?.low ?? "")) add("agreement", next.from, after!.to, "doesn't");
      else if (word.low === "who" && bareVerb(next)) add("agreement", next.from, next.to, withS(next.low));
    }
    // Her sisters's dog
    if (isPlural(word) && !irregularPlural(word) && /^['’]s$/.test(next?.text ?? "") && next!.from === word.to) add("possessive", word.from, next!.to, `${word.lemma.toLowerCase()}'s`, `${word.low}'`);
    // less people -> fewer
    if (word.low === "less" && next && isPlural(next) && !UNITS.has(next.low)) add("fewer", word.from, word.to, "fewer");
    // between she and the window; hands it to I
    if (/^(?:between|to|behind|with|for|at|near|nearest|beside|from|of|toward|towards|around|against)$/.test(word.low) && next && /^(?:he|she|they|we|I)$/.test(next.text) && (isStop(after) || after!.tag === "Preposition" || word.low === "between" && after!.low === "and"))
      add("pronoun", next.from, next.to, { he: "him", she: "her", they: "them", we: "us", i: "me" }[next.low]!);
    if (/^(?:between|to|with|at|for|behind|from)$/.test(word.low) && next && isName(next) && after?.low === "and" && at(i + 3)?.text === "I" && (word.low === "between" || isStop(at(i + 4)))) add("pronoun", at(i + 3)!.from, at(i + 3)!.to, "me");
    // The two boy's bikes -> boys'; Three cab's line the curb -> cabs
    if (MANY.has(word.low)) {
      const owner = next?.tag === "Adjective" ? i + 2 : i + 1, noun = at(owner), mark = at(owner + 1), owned = at(owner + 2);
      if (noun?.tag === "Noun" && isOne(noun) && /^['’]s$/.test(mark?.text ?? "") && mark!.from === noun.to) {
        const many = plural(noun.low);
        if (owned?.tag === "Noun") add("possessive", noun.from, mark!.to, /s$/.test(many) ? `${many}'` : `${many}'s`, many); else add("possessive", noun.from, mark!.to, many);
      }
    }

    // From here on, the subject and verb of a sentence or clause.
    // "and" joins two subjects as often as two clauses: Lena and Marcus stand. Only ", and" starts afresh.
    const opens = before?.low === "and" ? isStop(at(i - 2)) || /^(?:he|she|they|we|it)$/.test(word.low) && at(i - 2)?.tag !== "Pronoun" && !isName(at(i - 2)!) : isStop(before) || AFTER_BREAK.has(before!.low);
    if (!opens) continue;
    if (/^(?:him|her|them|me)$/.test(word.low) && isStop(before) && next?.low === "and") {
      let end = i + 2;
      while (at(end) && /^(?:Determiner|Adjective|Number)$/.test(words[end]!.tag)) end++;
      // The Mac reads "stand" and "enter" here as nouns.
      if (at(end)?.tag === "Noun" && (at(end + 1)?.tag === "Verb" || STAGE_VERB.test(at(end + 1)?.low ?? ""))) add("pronoun", word.from, word.to, { him: "he", her: "she", them: "they", me: "I" }[word.low]!);
    }
    const disagree = (verb: Word, many: boolean) => {
      if (many) { const base = thirdPerson(verb); if (base) add("agreement", verb.from, verb.to, PLURAL_FORM[base] ?? base); }
      else if (verb.low === "are" || verb.low === "were" && verb.tag === "Verb") add("agreement", verb.from, verb.to, verb.low === "are" ? "is" : "was");
      else if (bareVerb(verb)) add("agreement", verb.from, verb.to, withS(verb.low));
    };
    if (SINGLE_PRONOUN.has(word.low) || PLURAL_PRONOUN.has(word.low) || ANYBODY.has(word.low)) {
      const many = PLURAL_PRONOUN.has(word.low);
      let verb = next;
      if (verb && (/^(?:both|all|each|also|just|never|always|then|finally|slowly|quickly|quietly|suddenly|still)$/.test(verb.low))) verb = after;
      if (!verb || verb.low === "were") continue;
      if (verb.low === "do" && /^n['’]t$/.test(words[words.indexOf(verb) + 1]?.low ?? "") && !many) { const not = words[words.indexOf(verb) + 1]!; add("agreement", verb.from, not.to, "doesn't"); }
      else disagree(verb, many);
      continue;
    }
    // A noun phrase: The two tired guards | Her mother | Nina | Lena and Marcus | The stars above the desert
    // A capital says little at the start of a sentence: "Lamp smoke hangs".
    const named = (j: number) => isName(words[j]!) && (names.has(words[j]!.low) || !isStop(at(j - 1)));
    const looksLikeVerb = (j: number) => SELDOM_NOUNS.has(words[j]!.low) && !!at(j + 1) && (/^(?:Preposition|Adverb)$/.test(at(j + 1)!.tag) || /^(?:shut|open|closed)$/.test(at(j + 1)!.low));
    const phrase = (start: number): { end: number; head: Word; many: boolean; certain: boolean } | null => {
      let j = start, certain = false, led = false;
      while (at(j)) {
        const w = words[j]!;
        if (MANY.has(w.low)) { certain = true; led = true; j++; } else if (DETERMINER.has(w.low)) { led = true; j++; } else if (w.tag === "Adjective" || w.tag === "Number" || led && w.tag === "Verb" && /ed$/.test(w.low)) j++; else break;
      }
      let head = at(j);
      if (!head || ONE_OF.has(head.low)) return null;
      if (head.tag !== "Noun" && !isName(head)) return null;
      // The last noun before something that can be the verb. "truck headlights", "cab driver".
      while (at(j + 1)?.tag === "Noun" && !looksLikeVerb(j + 1) && !isPlural(words[j]!) && !(named(j) && !led && !isName(words[j + 1]!)) && /^\p{L}/u.test(words[j + 1]!.text) && words[j + 1]!.from === words[j]!.to + 1) head = words[++j]!;
      return { end: j + 1, head: head!, many: isPlural(head!), certain };
    };
    // After a comma comes more description as often as a new subject: "grey hair bound with pins".
    const aside = !!before && isStop(before) && !/^[.?!:;"“”'‘’—–-]+$/.test(before.text);
    // Each of the dancers are; Both of the guards watches; Several of the passengers screams
    if ((word.low === "each" || MANY.has(word.low)) && next?.low === "of") {
      const inner = phrase(i + 2), verb = inner && at(inner.end);
      if (inner?.many && verb && /^[a-z]+$/.test(verb.text)) disagree(verb, word.low !== "each");
      continue;
    }
    if (ONE_OF.has(word.low) || COLLECTIVE.has(word.low)) continue;
    const subject = phrase(i);
    if (!subject || COLLECTIVE.has(subject.head.low)) continue;
    let end = subject.end, many = subject.many, joined = false;
    // Mud, ash, and smoke
    for (let j = end; at(j)?.text === "," || at(j)?.low === "and";) {
      const joins = at(j)!.low === "and" || at(j + 1)?.low === "and", second = phrase(j + (at(j)!.text === "," && at(j + 1)?.low === "and" ? 2 : 1));
      if (!second) break;
      j = second.end;
      if (joins) { joined = many = true; end = j; break; }
    }
    if (!joined && at(end)?.low === "and" && /^(?:him|me|them)$/.test(at(end + 1)?.low ?? "") && at(end + 2)?.tag === "Verb" && named(end - 1)) add("pronoun", at(end + 1)!.from, at(end + 1)!.to, { him: "he", me: "I", them: "they" }[at(end + 1)!.low]!);
    // The detectives car idles -> detective's
    const owner = at(subject.end - 1), owned = at(subject.end);
    if (!joined && subject.many && !subject.certain && owner && /s$/.test(owner.low) && PEOPLE.has(owner.lemma.toLowerCase()) && owned?.tag === "Noun" && (isOne(owned) || isPlural(owned)) && at(subject.end + 1)?.tag === "Verb" && !SHARED_ROOM.has(owned.low) && !ACTION_VERBS.has(thirdPerson(owned)) && !ACTION_VERBS.has(owned.low))
      add("possessive", owner.from, owner.to, `${owner.lemma.toLowerCase()}'s`, `${owner.low}'`);
    // One phrase in between: The stars above the desert glows
    if (!joined && at(end)?.tag === "Preposition" && !/^(?:like|as)$/.test(at(end)!.low)) {
      const inner = phrase(end + 1);
      if (inner && at(inner.end) && (at(inner.end)!.tag === "Verb" || looksLikeVerb(inner.end) || many && ACTION_VERBS.has(thirdPerson(at(inner.end)!))) && (DETERMINER.has(at(end + 1)!.low) || at(end)!.low === "of")) end = inner.end;
    }
    const verb = at(end);
    if (!verb || isStop(verb) || !/^[a-z]+$/.test(verb.text) || UNITS.has(subject.head.low) || aside && !many) continue;
    // Cash, a badge, and a revolver sit on the dresser: the last of a list, not a new clause.
    if (before?.low === "and" && !many && !clauseHasVerb(i - 1)) continue;
    const follows = at(end + 1);
    // Lamp smoke hangs: the verb is still to come.
    if (follows && thirdPerson(follows)) continue;
    const verbLike = verb.tag === "Verb" || ACTION_VERBS.has(thirdPerson(verb)) && (isStop(follows) && !isStop(before) || !!follows && /^(?:Preposition|Adverb|Determiner|Pronoun|Particle)$/.test(follows.tag));
    if (many && verbLike) disagree(verb, true);
    else if (!many && (isOne(subject.head) || isName(subject.head))) {
      if (verb.tag === "Verb") disagree(verb, false);
      else if (looksLikeVerb(end)) add("agreement", verb.from, verb.to, withS(verb.low));
    }
  }
  return out;
}

const MESSAGES: Record<string, string> = {
  "sound-alike": "may be the wrong word.", "of-have": "should be \"have\" here.", apostrophe: "needs an apostrophe.", possessive: "may have an apostrophe in the wrong place.", article: "doesn't fit the next word.",
  "verb-form": "is the wrong verb form.", fewer: "should be \"fewer\" for things you can count.", pronoun: "is the wrong pronoun here.", agreement: "doesn't match its subject.", repeat: "appears twice in a row.", other: "may be a grammar mistake.",
};

/** What to show for one paragraph. `names` are the script's character names in lower case. */
export function grammarFindings(paragraph: Paragraph, reading: GrammarReading, names: ReadonlySet<string> = new Set()): Finding[] {
  const text = grammarText(paragraph), spoken = SPOKEN.has(paragraph.type);
  const words = reading.words.map(([from, to, tag, lemma]) => ({ text: text.slice(from, to), low: text.slice(from, to).toLowerCase().replace(/’/g, "'"), tag, lemma, from, to }));
  // A doubled verb also looks like a noun with the wrong verb; say the plain thing.
  const own = ownFindings(words, text, spoken, names).sort((a, b) => Number(b.rule === "repeat") - Number(a.rule === "repeat"));
  const all: { rule: string; from: number; to: number; fixes: string[] }[] = [];
  for (const finding of own) if (!all.some((other) => other.from < finding.to && other.to > finding.from)) all.push(finding);
  for (const { from, to, fixes } of reading.issues) {
    const was = text.slice(from, to), low = was.toLowerCase().replace(/’/g, "'"), fix = fixes[0]?.toLowerCase();
    if (!fix || all.some((other) => other.from < to && other.to > from)) continue;
    const parts = low.split(" "), fixed = fix.split(" ");
    // "Use your left. Now your right." A side, not "you're right".
    if (low === "your" && /^\s+(?:right|left)(?![\p{L}\p{N}])/u.test(text.slice(to)) && (/\b(?:left|side|hand)\b/i.test(text) || /\p{L}\s*$/u.test(text.slice(0, from)) && !/(?:that|if|think|know|say|says|said|guess|hope|and|but|because|so|when|while)\s+$/i.test(text.slice(0, from)))) continue;
    // "slower then" to "than": the checker marks the phrase and offers the word.
    const alike = parts.some((part) => fixed.some((word) => soundsAlike(part, word)));
    if (spoken && !alike || low === "beside") continue;
    // "the the" is the repeated-words check's.
    if (new Set(parts).size < parts.length) continue;
    if (!alike) {
      const start = words.findIndex((word) => word.from >= from), lead = words.slice(0, start).reverse().findIndex((word) => /^[.?!:;—–-]+$/.test(word.text));
      const first = lead < 0 ? words[0] : words[start - lead];
      // "Neither of them is moving" is right, and so is a line that starts with its verb: "Looks at the page."
      if (first && (ONE_OF.has(first.low) || first.from === from && first.tag === "Verb")) continue;
      // "Lamp smoke hangs": smoke is not the verb.
      const after = words.find((word) => word.from >= to);
      if (fix === withS(low) && after && thirdPerson(after)) continue;
    }
    // Keep to the word that is wrong.
    const index = parts.length > 1 && fixed.length === 1 ? parts.findIndex((part) => soundsAlike(part, fix)) : -1;
    const start = index < 0 ? from : from + parts.slice(0, index).join(" ").length + (index ? 1 : 0);
    all.push({ rule: alike ? "sound-alike" : "other", from: start, to: index < 0 ? to : start + parts[index]!.length, fixes: [...fixes] });
  }
  const seen = new Map<string, number>(), written = checkedText(paragraph);
  // A fix across a line break or an inline note would take it out.
  return all.filter(({ from, to }) => !/[\n\u0001]/.test(written.slice(from, to))).sort((a, b) => a.from - b.from).map(({ rule, from, to, fixes }) => {
    const was = text.slice(from, to), context = findingContext(text, from, to), key = `${rule}\u0000${context}`, n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    if (rule === "repeat") return { id: findingId("grammar.repeat", paragraph.id, context, n), paragraphId: paragraph.id, from, to, kind: "repeat", rule: "grammar.repeat", message: `"${fixes[0]}" ${MESSAGES.repeat}`, replacement: fixes[0]! };
    return { id: findingId(`grammar.${rule}`, paragraph.id, context, n), paragraphId: paragraph.id, from, to, kind: "grammar", rule: `grammar.${rule}`, message: `"${was}" ${MESSAGES[rule]}`, replacement: fixes[0]!, ...(fixes.length > 1 ? { alternatives: fixes } : {}) };
  });
}
