// E2: the seam between Kener and whoever actually sends a text message.
//
// **No provider is wired.** Which one to use (Twilio, Bird or another) is not
// decided, and the channel is built so that deciding it is one file: implement
// `SmsProvider`, call `registerSmsProvider` once at startup. Until then
// `getSmsProvider()` is null, the channel reports itself unavailable, and no
// subscriber can add a phone number, which is the safe state for a channel that
// costs money per message.
//
// The interface is deliberately small. Everything Kener has to get right before
// a message leaves (verification, per-number and monthly limits, the opt-out
// line) happens before `send`, so a provider adapter has nothing to defend.

export interface SmsMessage {
  /** E.164, `+` and digits. */
  to: string;
  body: string;
  /** Stable per message, for the provider's own logs. Not shown to the recipient. */
  reference: string;
}

export interface SmsSendResult {
  ok: boolean;
  /** The provider's id for the message, kept on the delivery row. */
  messageId?: string;
  error?: string;
  /** Retrying cannot help: a number that cannot receive, a rejected sender. */
  permanent?: boolean;
  /** The number is not a reachable mobile number. The subscription is dead, not the provider. */
  invalidNumber?: boolean;
}

export interface SmsProvider {
  /** Shown on delivery rows. */
  readonly name: string;
  send(message: SmsMessage): Promise<SmsSendResult>;
}

let provider: SmsProvider | null = null;

export function registerSmsProvider(next: SmsProvider): void {
  provider = next;
}

export function getSmsProvider(): SmsProvider | null {
  return provider;
}

/** Test seam. */
export function clearSmsProvider(): void {
  provider = null;
}
