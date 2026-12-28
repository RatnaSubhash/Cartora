import { createTransport } from "nodemailer";

export interface Message {
  to: string; // an email address or a mobile number
  subject: string;
  text: string; // plain text only, so that a name can't bring its own HTML
}
export type Sender = (message: Message) => Promise<void>;

export const printed: Sender = async ({ to, subject, text }) => {
  console.log(`\n[message to ${to}] ${subject}\n${text}\n`);
};

export function smtp(url: string, from: string): Sender {
  const transport = createTransport(url, { from });
  return async (message) => void (await transport.sendMail({ ...message }));
}

/** Posts {to, text} as JSON. SMS companies in India each have their own format, so a small adapter may be needed. */
export function smsGateway(url: string, token: string): Sender {
  return async ({ to, text }) => {
    const answer = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ to, text }), signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) throw new Error(`The SMS gateway answered ${answer.status}`);
  };
}

export const byContact = (mail: Sender, sms: Sender): Sender => (message) => (message.to.includes("@") ? mail : sms)(message);
