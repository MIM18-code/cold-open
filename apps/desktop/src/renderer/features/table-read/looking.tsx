/** The first time, the panel's code and the list of voices each take a moment. Both show this until the panel can. */
export function LookingForVoices() {
  return <p className="reader-looking" role="status">Checking for voices…</p>;
}
