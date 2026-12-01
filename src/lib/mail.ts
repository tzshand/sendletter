// Sending mail through Resend. Its send() resolves with {error} instead of
// throwing, so an unchecked call looks like a delivered email when it was refused.

type Mailer = {
  emails: {
    send: (msg: { from: string; to: string; subject: string; html: string }) => Promise<{ data?: unknown; error?: { message?: string } | null }>;
  };
};

/** Sends one message and throws if the mailer says no. */
export async function sendChecked(resend: Mailer, msg: { from: string; to: string; subject: string; html: string }): Promise<void> {
  const res = await resend.emails.send(msg);
  if (res?.error) throw new Error(res.error.message || "mail send rejected");
}
