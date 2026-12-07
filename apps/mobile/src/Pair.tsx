import { useEffect, useRef, useState } from "react";
import { Image, Keyboard, KeyboardAvoidingView, Linking, ScrollView, TextInput, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Action, c, Caption, Heading, Label, NavBar, Symbol } from "./ui";
import { decodePairing } from "./pairing";
import { linkCrypto } from "./link-crypto";

export function Pair({ scan, initialError, back }: { scan(raw: string): Promise<void>; initialError: string; back?(): void }) {
  const insets = useSafeAreaInsets();
  const scroll = useRef<ScrollViewInstance>(null), inputY = useRef(0);
  const [permission, ask] = useCameraPermissions();
  const [camera, showCamera] = useState(false), [manual, enter] = useState(false);
  const [raw, setRaw] = useState(""), [error, setError] = useState(initialError);
  const locked = useRef(false);
  useEffect(() => {
    const listener = Keyboard.addListener("keyboardDidShow", () => {
      if (manual) scroll.current?.scrollTo({ y: Math.max(0, inputY.current - 16), animated: true });
    });
    return () => listener.remove();
  }, [manual]);
  async function read(value: string) {
    if (locked.current) return;
    locked.current = true;
    try {
      decodePairing(value, linkCrypto);
      showCamera(false);
      await scan(value);
    } catch (e) { setError(e instanceof SyntaxError || e instanceof TypeError ? "Use the QR code or Copy app pairing code in the Mac’s Phone Companion." : e instanceof Error ? e.message : "Couldn’t pair. Start pairing again on the Mac."); }
    finally { locked.current = false; }
  }
  async function start() {
    setError("");
    if (!permission?.granted && !(await ask()).granted) {
      setError("Camera access is off for Cold Open. Tap Open Settings and turn on Camera, or paste the pairing code instead."); return;
    }
    showCamera(true);
  }
  return <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={insets.top} style={{ flex: 1 }}>
    {back && <NavBar title="" leading={<Action label="Note" icon="chevron.left" press={back} />} />}
    <ScrollView ref={scroll} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive"
      contentContainerStyle={{ flexGrow: 1, padding: 24, paddingBottom: 32, gap: 16 }}>
      {!manual && <Image accessible={false} accessibilityElementsHidden importantForAccessibility="no"
        source={require("../assets/mark.png")} style={{ height: 66, width: 66, marginLeft: -7 }} />}
      <View><Heading>Pair with your Mac</Heading>
        <Label style={{ color: c.sub }}>{manual
          ? "On the Mac, open Tools → Phone Companion, tick Remember this iPhone (for your own phone), start pairing, and choose Copy app pairing code. Paste that code here, then tap Pair."
          : "On your Mac, open your script in Cold Open. Choose Tools → Phone Companion, tick Remember this iPhone (so it doesn’t expire after two hours), then click Start phone pairing and scan the QR code."}</Label>
      </View>
      {!manual && <><View style={{ backgroundColor: c.group, minHeight: 220, justifyContent: "center", alignItems: "center",
        padding: camera ? 0 : 24, borderRadius: 18, overflow: "hidden", gap: 16 }}>
        {camera ? <CameraView style={{ width: "100%", height: 260 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={e => void read(e.data)} /> : <>
          <Symbol name="qrcode.viewfinder" size={76} />
          <Label style={{ fontWeight: "600" }}>Scan the code on your Mac</Label>
        </>}
      </View>
      </>}
      {error ? <View style={{ gap: 8 }}>
        <Label accessibilityRole="alert" style={{ color: c.danger }}>{error}</Label>
        {/^Camera access is off/.test(error) && <Action label="Open Settings" press={() => void Linking.openSettings()} />}
      </View> : null}
      {manual && <View onLayout={e => { inputY.current = e.nativeEvent.layout.y; }}><TextInput accessibilityLabel="Private pairing code" value={raw} onChangeText={value => { setRaw(value); setError(""); }}
        autoFocus autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="none"
        keyboardType="default" dataDetectorTypes="none" returnKeyType="join" submitBehavior="blurAndSubmit"
        onSubmitEditing={e => void read(e.nativeEvent.text)} secureTextEntry placeholder="Paste pairing code"
        style={{ fontSize: 17, backgroundColor: c.group, color: c.ink, borderRadius: 10, padding: 12 }} /></View>}
      <Action primary icon={manual ? "link" : "camera"} label={manual ? "Pair" : camera ? "Close camera" : "Scan code"}
        press={() => manual ? void read(raw) : camera ? showCamera(false) : void start()} />
      <Action label={manual ? "Use camera instead" : "Paste a pairing code"} press={() => { enter(!manual); showCamera(false); setError(""); }} />
      {!manual && <>
      <Caption>Leave Remember this iPhone unticked only for a temporary two-hour pairing.</Caption>
      <View style={{ gap: 6 }}>
        <Label accessibilityRole="header" style={{ fontWeight: "700" }}>Away from home?</Label>
        <Caption>A pairing made at home works only on your home network. Tailscale, a separate app that
          privately links your own devices, keeps this iPhone connected anywhere. Set it up while you are still at the Mac.</Caption>
        <Caption>1. Install Tailscale on this iPhone and sign in with the same account as your Mac.</Caption>
        <Caption>2. On the Mac, open Tools → Phone Companion and follow Use from anywhere.</Caption>
        <Caption>3. To pair, choose Tailscale under Connect through on the Mac, tick Remember this iPhone and start pairing. Scan the new code here.</Caption>
        <Caption>4. On the road, keep Tailscale on, here and on the Mac. The Mac must stay awake with Cold Open and your script open: tick Keep this Mac awake in Phone Companion.</Caption>
        <Action label="Get Tailscale" icon="arrow.up.forward.app"
          press={() => void Linking.openURL("https://apps.apple.com/app/tailscale/id1470499037")} />
      </View>
      </>}
    </ScrollView>
  </KeyboardAvoidingView>;
}
