export type Sent = { to: string; subject: string; html: string; attachments?: { filename: string; content: string }[] };
export const sent: Sent[] = [];
/** A test can make the mailer refuse a message by returning an error string for it (like Resend's 4xx replies). */
export let rejectIf: ((m: Sent) => string | null) | null = null;
export const setReject = (f: typeof rejectIf) => { rejectIf = f; };
/** Replace delivery (used by the preview script to really send); return an error string to refuse. */
export let sender: ((m: Sent) => Promise<string | null>) | null = null;
export const setSender = (f: typeof sender) => { sender = f; };
export const clear = () => { sent.length = 0; rejectIf = null; };
export class Resend {
  constructor() {}
  emails = {
    send: async (msg: Sent) => {
      const why = rejectIf?.(msg);
      if (why) return { data: null, error: { message: why } };
      const bad = await sender?.(msg);
      if (bad) return { data: null, error: { message: bad } };
      sent.push(msg);
      return { data: { id: "email_1" }, error: null };
    },
  };
}
