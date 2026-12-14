import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { addApiKey, replaceApiKey, type Account, type ApiKeyProvider } from "../shared/contracts";
import { Button, Field, InlineAction, muted, Notice, row, type ThemeProps } from "./components";
import { useAction } from "./data";
import { errorMessage, SPEND_LIMITS, spendLimitSentence } from "./format";
import { openExternal } from "./web";

export type AddKeyFormProps = ThemeProps & {
  provider: ApiKeyProvider;
  host: { id: string };
  onClose(): void;
  onAdded?(account: Account): void;
  onChanged?(): void;
};

export type ReplaceKeyFormProps = ThemeProps & {
  account: Account & { provider: ApiKeyProvider };
  host: { id: string };
  onClose(): void;
  onChanged?(): void;
};

export function AddKeyForm({ provider, theme, host, onClose, onAdded, onChanged }: AddKeyFormProps) {
  const add = useRpc(addApiKey);
  const action = useAction(host.id, onChanged);
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const busy = action.isPending;
  const openLimits = () => {
    setLinkError(null);
    void openExternal(SPEND_LIMITS[provider].url).catch(error => {
      setLinkError(`${errorMessage(error)} ${SPEND_LIMITS[provider].url}`);
    });
  };
  const submit = () => {
    const trimmedLabel = label.trim();
    const submittedKey = key.trim();
    if (busy || !trimmedLabel || !submittedKey) return;
    setKey("");
    action.run(async () => {
      const created = await add({ provider, label: trimmedLabel, key: submittedKey });
      onAdded?.(created);
      onClose();
    });
  };
  const close = () => {
    setKey("");
    onClose();
  };
  return <View style={{ gap: 10, padding: 12, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10 }}>
    <View style={row}>
      <Field theme={theme} value={label} onChangeText={setLabel} maxLength={80} placeholder="Name, e.g. Backup" accessibilityLabel="API key name" autoFocus />
      <Field theme={theme} value={key} onChangeText={setKey} maxLength={512} placeholder="Paste API key" accessibilityLabel="API key"
        secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="none" onSubmitEditing={submit} />
    </View>
    <View style={row}>
      <Button theme={theme} variant="primary" disabled={busy || !label.trim() || !key.trim()} onPress={submit}>{busy ? "Adding…" : "Add"}</Button>
      <Button theme={theme} variant="ghost" disabled={busy} onPress={close}>Cancel</Button>
    </View>
    <View style={{ ...row, gap: 6 }}>
      <Text style={muted(theme)}>{spendLimitSentence(provider)}</Text>
      <InlineAction theme={theme} onPress={openLimits}>Open spend limits</InlineAction>
    </View>
    {linkError ? <Notice theme={theme} tone="warning">{linkError}</Notice> : null}
    {action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
  </View>;
}

export function ReplaceKeyForm({ account, theme, host, onClose, onChanged }: ReplaceKeyFormProps) {
  const replace = useRpc(replaceApiKey);
  const action = useAction(host.id, onChanged);
  const [key, setKey] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const busy = action.isPending;
  const openLimits = () => {
    setLinkError(null);
    void openExternal(SPEND_LIMITS[account.provider].url).catch(error => {
      setLinkError(`${errorMessage(error)} ${SPEND_LIMITS[account.provider].url}`);
    });
  };
  const submit = () => {
    const submittedKey = key.trim();
    if (busy || !submittedKey) return;
    setKey("");
    action.run(async () => {
      await replace({ accountId: account.id, key: submittedKey });
      onClose();
    });
  };
  const close = () => {
    setKey("");
    onClose();
  };
  return <View style={{ gap: 10 }}>
    <Field theme={theme} value={key} onChangeText={setKey} maxLength={512} placeholder="Paste API key" accessibilityLabel="API key"
      secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off" textContentType="none" autoFocus onSubmitEditing={submit} />
    <View style={row}>
      <Button theme={theme} variant="primary" disabled={busy || !key.trim()} onPress={submit}>{busy ? "Replacing…" : "Replace key"}</Button>
      <Button theme={theme} variant="ghost" disabled={busy} onPress={close}>Cancel</Button>
    </View>
    <View style={{ ...row, gap: 6 }}>
      <Text style={muted(theme)}>{spendLimitSentence(account.provider)}</Text>
      <InlineAction theme={theme} onPress={openLimits}>Open spend limits</InlineAction>
    </View>
    {linkError ? <Notice theme={theme} tone="warning">{linkError}</Notice> : null}
    {action.error ? <Notice theme={theme} tone="danger">{errorMessage(action.error)}</Notice> : null}
  </View>;
}
