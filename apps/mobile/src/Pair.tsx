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
  const [remoteHelp, setRemoteHelp] = useState(false);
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
        <Label style={{ color: c.sub }}>On your Mac, open Tools → Phone Companion and click Start phone pairing.{manual ? " Choose Copy app pairing code." : ""}</Label>
        <Caption>For your own phone, check Remember this iPhone before pairing. Otherwise the connection expires after two hours.</Caption>
      </View>
      {!manual && <View style={{ backgroundColor: c.group, minHeight: 220, justifyContent: "center", alignItems: "center",
        padding: camera ? 0 : 24, borderRadius: 18, overflow: "hidden" }}>
        {camera ? <CameraView style={{ width: "100%", height: 260 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={e => void read(e.data)} /> : <Symbol name="qrcode.viewfinder" size={76} />}
      </View>}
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
      {!manual && <View style={{ gap: 6 }}>
        <Action label={remoteHelp ? "Hide Tailscale setup" : "Connect away from home"} icon={remoteHelp ? "chevron.up" : "chevron.down"}
          press={() => setRemoteHelp(!remoteHelp)} />
        {remoteHelp && <>
          <Caption>1. On the Mac, follow Use from anywhere in Phone Companion. Sign in to Tailscale on this iPhone with the same account.</Caption>
          <Caption>2. In Phone Companion on the Mac, choose Tailscale under Connect through. Check Remember this iPhone, start pairing and scan the new code here.</Caption>
          <Caption>3. Leave the script open, turn on Keep this Mac awake and keep Tailscale connected on both devices.</Caption>
          <Action label="Get Tailscale" icon="arrow.up.forward.app"
            press={() => void Linking.openURL("https://apps.apple.com/app/tailscale/id1470499037")} />
        </>}
      </View>}
    </ScrollView>
  </KeyboardAvoidingView>;
}
