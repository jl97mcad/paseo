import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Text,
  View,
  StyleSheet,
} from "react-native";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { randomUUID } from "expo-crypto";
import {
  FetchAgentTimelineResponseMessageSchema,
  SendAgentMessageResponseMessageSchema,
} from "@getpaseo/protocol/messages";

const origin = process.env.EXPO_PUBLIC_CI_KEEPER_ORIGIN;
async function post(path: "/pair" | "/chat", credential: string, body: unknown) {
  if (!origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw new Error();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const reply = await fetch(origin + path, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!reply.ok || reply.url !== origin + path) throw new Error();
    return await reply.json();
  } finally {
    clearTimeout(timeout);
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 16, backgroundColor: "#fff" },
  flex: { flex: 1 },
  title: { fontSize: 22, fontWeight: "600" },
  row: { paddingVertical: 12 },
  author: { fontWeight: "600" },
  body: { fontSize: 16 },
  input: { borderWidth: 1, borderColor: "#777", padding: 12, marginVertical: 8, maxHeight: 160 },
});
interface Message {
  key: string;
  author: string;
  text: string;
}
function renderMessage({ item }: { item: Message }) {
  return (
    <View style={styles.row}>
      <Text style={styles.author}>{item.author}</Text>
      <Text selectable style={styles.body}>
        {item.text}
      </Text>
    </View>
  );
}

function Chat() {
  const [session, setSession] = useState("");
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [pending, setPending] = useState<string>();
  const busy = useRef(false);
  const holder = useRef<string | undefined>(undefined);
  const list = useRef<FlatList<Message>>(null);
  const input = useRef<EditingTextInputHandle>(null);
  const scroll = useCallback(() => list.current?.scrollToEnd(), []);
  const clear = useCallback(() => {
    input.current?.reset();
    setDraft("");
  }, []);
  useEffect(() => {
    if (!session) return;
    let closed = false;
    async function refresh() {
      if (busy.current || closed) return;
      busy.current = true;
      try {
        const requestId = randomUUID();
        const response = await post("/chat", session, {
          type: "fetch_agent_timeline_request",
          agentId: "ci-keeper",
          requestId,
        });
        const { payload } = FetchAgentTimelineResponseMessageSchema.parse(response);
        if (closed) return;
        if (
          payload.agentId !== "ci-keeper" ||
          payload.requestId !== requestId ||
          payload.error ||
          !payload.epoch ||
          (holder.current && holder.current !== payload.epoch)
        )
          throw new Error();
        holder.current = payload.epoch;
        setMessages(
          payload.entries.map(({ item, seqStart }) => {
            if (item.type !== "user_message" && item.type !== "assistant_message")
              throw new Error();
            return {
              key: String(seqStart),
              author: item.type === "user_message" ? "You" : "CI Keeper",
              text: item.text,
            };
          }),
        );
        if (
          pending &&
          payload.entries.some(
            ({ item }) => item.type === "user_message" && item.clientMessageId === pending,
          )
        ) {
          setPending(undefined);
          clear();
        }
        setNotice("");
      } catch {
        if (!closed) {
          setMessages([]);
          setNotice("Chat unavailable. Reconnecting…");
        }
      } finally {
        busy.current = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      closed = true;
      clearInterval(timer);
    };
  }, [session, pending, clear]);

  const submit = useCallback(async () => {
    if (busy.current || !draft.trim()) return;
    busy.current = true;
    try {
      if (!session) {
        const result = await post("/pair", draft.trim(), null);
        if (typeof result.session !== "string" || !/^[a-f0-9]{64}$/.test(result.session))
          throw new Error();
        setSession(result.session);
        clear();
      } else {
        const messageId = pending ?? randomUUID();
        setPending(messageId);
        const requestId = randomUUID();
        const result = await post("/chat", session, {
          type: "send_agent_message_request",
          agentId: "ci-keeper",
          requestId,
          messageId,
          text: draft,
        });
        const { payload } = SendAgentMessageResponseMessageSchema.parse(result);
        if (payload.requestId !== requestId || payload.agentId !== "ci-keeper" || !payload.accepted)
          throw new Error();
        clear();
        setPending(undefined);
      }
      setNotice("");
    } catch {
      setNotice(
        session
          ? "Send unconfirmed. Retry the same message."
          : "Pairing failed. Check the invitation.",
      );
    } finally {
      busy.current = false;
    }
  }, [clear, draft, pending, session]);

  const sendLabel = pending ? "Retry" : "Send";
  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <Text style={styles.title}>CI Keeper</Text>
        <FlatList
          ref={list}
          data={messages}
          onContentSizeChange={scroll}
          renderItem={renderMessage}
        />
        {notice ? <Text accessibilityLiveRegion="polite">{notice}</Text> : null}
        <EditingTextInput
          ref={input}
          onChangeText={setDraft}
          editable={!pending}
          secureTextEntry={!session}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={!!session}
          maxLength={session ? 8192 : 64}
          placeholder={session ? "Message CI Keeper" : "One-time invitation"}
          style={styles.input}
        />
        <Button title={!session ? "Pair" : sendLabel} disabled={!draft.trim()} onPress={submit} />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function KeeperApp() {
  return (
    <SafeAreaProvider>
      <Chat />
    </SafeAreaProvider>
  );
}
