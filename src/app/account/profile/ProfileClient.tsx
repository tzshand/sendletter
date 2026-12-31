"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { enrollPasskey, usePasskeysSupported, wasDismissed } from "@/lib/passkey";
import { loadStripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useStripe, useElements } from "@stripe/react-stripe-js";
import {
  CreditCard,
  Check,
  Loader2,
  AlertTriangle,
  Trash2,
  KeyRound,
  Monitor,
} from "lucide-react";
import { BillingAddressCard, type BillingAddressValue } from "./BillingAddressCard";

const stripePromise = loadStripe(
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!
);


type Props = {
  account: {
    email: string;
    hasPaymentMethod: boolean;
    createdAt: string;
    hasPasskey: boolean;
    canRemovePasskey: boolean;
  };
  sessions: Array<{
    id: string;
    device: string;
    createdAt: string;
    lastSeenAt: string;
    current: boolean;
  }>;
  cardInfo: { brand: string; last4: string } | null;
  billingAddress: BillingAddressValue;
  billingSource: string | null;
};

function CardForm({ onSuccess }: { onSuccess: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!stripe || !elements) return;

    setLoading(true);
    setError("");

    const result = await stripe.confirmSetup({
      elements,
      confirmParams: { return_url: window.location.href },
      redirect: "if_required",
    });

    if (result.error) {
      setError(result.error.message || "Failed to save card");
      setLoading(false);
    } else {
      // Tell our backend the card was saved (don't wait for webhook)
      await fetch("/api/stripe/confirm-card", { method: "POST" });
      setLoading(false);
      onSuccess();
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <PaymentElement />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button
        type="submit"
        disabled={!stripe || loading}
        className="w-full flex items-center justify-center gap-2 bg-gray-900 text-white text-sm font-semibold py-2.5 rounded-lg hover:bg-gray-800 disabled:opacity-50 transition-colors"
      >
        {loading && <Loader2 size={16} className="animate-spin" />}
        Save Card
      </button>
    </form>
  );
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 2) return "Active now";
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  return new Date(iso).toLocaleDateString("en-CA");
}

export function ProfileClient({
  account,
  cardInfo,
  billingAddress,
  billingSource,
  sessions: initialSessions,
}: Props) {
  const router = useRouter();
  const [showCardForm, setShowCardForm] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [cardLoading, setCardLoading] = useState(false);
  const [removeLoading, setRemoveLoading] = useState(false);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const [hasPasskey, setHasPasskey] = useState(account.hasPasskey);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeyError, setPasskeyError] = useState("");
  const canUsePasskeys = usePasskeysSupported();
  const [removeKeyConfirm, setRemoveKeyConfirm] = useState(false);
  const [sessions, setSessions] = useState(initialSessions);
  const [sessionBusy, setSessionBusy] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState("");

  async function refreshSessions() {
    try {
      const res = await fetch("/api/sessions");
      if (res.ok) setSessions((await res.json()).sessions);
    } catch {
      /* the list is already rendered from the server; leave it */
    }
  }

  async function endSession(id: string) {
    setSessionBusy(id);
    setSessionError("");
    try {
      const res = await fetch(`/api/sessions/${id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not end that session");
      // Ending your own session is a sign-out; anything else just updates the list.
      if (data.ended_current) {
        router.push("/login");
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : "Could not end that session");
    } finally {
      setSessionBusy(null);
    }
  }

  async function endOtherSessions() {
    setSessionBusy("others");
    setSessionError("");
    try {
      const res = await fetch("/api/sessions", { method: "DELETE" });
      if (!res.ok) throw new Error("Could not end the other sessions");
      setSessions((prev) => prev.filter((s) => s.current));
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : "Could not end the other sessions");
    } finally {
      setSessionBusy(null);
    }
  }

  async function removePasskeys() {
    setPasskeyLoading(true);
    setPasskeyError("");
    try {
      const res = await fetch("/api/passkey", { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not remove your passkeys");
      setHasPasskey(false);
      setRemoveKeyConfirm(false);
      // Removal also ends other sessions server-side — reflect that here rather
      // than leaving a stale list on screen.
      await refreshSessions();
    } catch (err) {
      setPasskeyError(err instanceof Error ? err.message : "Could not remove your passkeys");
    } finally {
      setPasskeyLoading(false);
    }
  }

  // Same inline enrollment the signup page runs — for anyone who dismissed the
  // prompt then, or who signed up before passkeys existed.
  async function addPasskey() {
    setPasskeyLoading(true);
    setPasskeyError("");
    try {
      const ticketRes = await fetch("/api/passkey/enroll-ticket", { method: "POST" });
      if (!ticketRes.ok) throw new Error("Could not start passkey setup");
      const { ticket } = await ticketRes.json();
      const token = await enrollPasskey(ticket);
      const res = await fetch("/api/passkey/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) throw new Error("Could not finish passkey setup");
      setHasPasskey(true);
    } catch (err) {
      if (!wasDismissed(err)) {
        setPasskeyError(err instanceof Error ? err.message : "Passkey setup failed");
      }
    } finally {
      setPasskeyLoading(false);
    }
  }

  async function openCardForm() {
    setCardLoading(true);
    setRemoveConfirm(false);
    setRemoveError("");
    try {
      const res = await fetch("/api/stripe/setup-intent", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setClientSecret(data.clientSecret);
        setShowCardForm(true);
      }
    } finally {
      setCardLoading(false);
    }
  }

  async function handleRemoveCard() {
    setRemoveLoading(true);
    setRemoveError("");
    try {
      const res = await fetch("/api/stripe/remove-card", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        router.refresh();
      } else {
        setRemoveError(data.error || "Failed to remove card");
      }
    } catch {
      setRemoveError("Something went wrong");
    } finally {
      setRemoveLoading(false);
      setRemoveConfirm(false);
    }
  }

  return (
    <div>
      <div className="max-w-2xl space-y-6">
        <h1 className="text-xl font-semibold text-gray-900">Profile &amp; billing</h1>

        {/* Payment Method */}
        <section className="bg-white rounded-xl border border-gray-200 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <CreditCard size={18} className="text-gray-400" />
            <h2 className="text-sm font-semibold text-gray-900">Payment Method</h2>
          </div>

          {showCardForm && clientSecret ? (
            <div>
              <Elements stripe={stripePromise} options={{ clientSecret }}>
                <CardForm onSuccess={() => { setShowCardForm(false); router.refresh(); }} />
              </Elements>
              <button
                onClick={() => setShowCardForm(false)}
                className="mt-2 text-sm text-gray-500 hover:text-gray-900 transition-colors"
              >
                Cancel
              </button>
            </div>
          ) : cardInfo ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="bg-gray-100 rounded-lg px-3 py-2 text-sm font-mono">
                    {cardInfo.brand.toUpperCase()} •••• {cardInfo.last4}
                  </div>
                  <span className="text-xs text-green-600 font-medium">Active</span>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    onClick={openCardForm}
                    disabled={cardLoading}
                    className="text-sm text-gray-500 hover:text-gray-900 transition-colors disabled:opacity-50"
                  >
                    {cardLoading ? <Loader2 size={14} className="animate-spin" /> : "Change"}
                  </button>
                  <button
                    onClick={() => setRemoveConfirm(true)}
                    className="text-sm text-gray-400 hover:text-red-600 transition-colors"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
              {removeConfirm && (
                <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                  <p className="text-sm text-red-800 mb-2">
                    Remove your payment method? This will deactivate your API key. Any outstanding balance will be charged first.
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleRemoveCard}
                      disabled={removeLoading}
                      className="flex items-center gap-1.5 bg-red-600 text-white text-xs font-semibold px-3 py-1.5 rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
                    >
                      {removeLoading && <Loader2 size={12} className="animate-spin" />}
                      Remove Card
                    </button>
                    <button
                      onClick={() => { setRemoveConfirm(false); setRemoveError(""); }}
                      className="text-xs text-gray-500 hover:text-gray-900 px-3 py-1.5 transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                  {removeError && (
                    <p className="text-xs text-red-600 mt-2">{removeError}</p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 mb-3 text-sm text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
                <AlertTriangle size={14} />
                A payment method is required to use the API.
              </div>
              <button
                onClick={openCardForm}
                disabled={cardLoading}
                className="flex items-center justify-center gap-2 bg-gray-900 text-white text-sm font-semibold px-4 py-2.5 rounded-lg hover:bg-gray-800 disabled:opacity-50 transition-colors"
              >
                {cardLoading && <Loader2 size={16} className="animate-spin" />}
                Add Payment Method
              </button>
            </div>
          )}
        </section>

        <BillingAddressCard initial={billingAddress} source={billingSource} />

        {/* Sign-in */}
        {canUsePasskeys && (
          <section className="bg-white rounded-xl border border-gray-200 p-5 shadow-sm">
            <div className="flex items-center gap-2 mb-4">
              <KeyRound size={18} className="text-gray-400" />
              <h2 className="text-sm font-semibold text-gray-900">Sign-in</h2>
            </div>

            {passkeyError && (
              <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2 mb-3">
                {passkeyError}
              </p>
            )}

            {hasPasskey ? (
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 ring-1 ring-emerald-200/60 flex items-center justify-center shrink-0">
                  <Check className="w-4 h-4 text-emerald-600" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-900">Passkey active</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    You sign in with your device. Your password alone will no longer
                    get you in — it now asks for the passkey too.
                  </p>

                  {!account.canRemovePasskey ? (
                    <p className="text-xs text-gray-400 mt-3">
                      This passkey is the only way into your account, so it can&apos;t be
                      removed. Set a password first if you want to remove it.
                    </p>
                  ) : removeKeyConfirm ? (
                    <div className="mt-3 rounded-lg bg-red-50 border border-red-200 p-3">
                      <p className="text-xs text-red-700 mb-2.5">
                        This removes <strong>every</strong> passkey on the account, on all
                        your devices — Canner doesn&apos;t support removing just one. Other
                        devices will also be signed out. You&apos;ll sign in with your
                        password afterwards.
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={removePasskeys}
                          disabled={passkeyLoading}
                          className="inline-flex items-center gap-1.5 bg-red-600 text-white text-xs font-semibold px-3 py-1.5 rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
                        >
                          {passkeyLoading && <Loader2 size={12} className="animate-spin" />}
                          Remove all passkeys
                        </button>
                        <button
                          onClick={() => setRemoveKeyConfirm(false)}
                          disabled={passkeyLoading}
                          className="text-xs font-medium text-gray-500 hover:text-gray-700 px-2 py-1.5"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      onClick={() => setRemoveKeyConfirm(true)}
                      className="text-xs font-medium text-gray-500 hover:text-red-600 transition-colors mt-3"
                    >
                      Remove passkey
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-gray-100 flex items-center justify-center shrink-0">
                  <KeyRound className="w-4 h-4 text-gray-500" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-900">Add a passkey</p>
                  <p className="text-xs text-gray-500 mt-0.5 mb-3">
                    Sign in with your fingerprint, face, or security key instead of
                    typing a password.
                  </p>
                  <button
                    onClick={addPasskey}
                    disabled={passkeyLoading}
                    className="inline-flex items-center gap-2 bg-gray-900 text-white text-sm font-semibold px-3 py-2 rounded-lg hover:bg-gray-800 disabled:opacity-50 transition-colors"
                  >
                    {passkeyLoading && <Loader2 size={14} className="animate-spin" />}
                    Set up passkey
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Active sessions */}
        <section className="bg-white rounded-xl border border-gray-200 p-5 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Monitor size={18} className="text-gray-400" />
              <h2 className="text-sm font-semibold text-gray-900">Where you&apos;re signed in</h2>
            </div>
            {sessions.filter((s) => !s.current).length > 0 && (
              <button
                onClick={endOtherSessions}
                disabled={sessionBusy !== null}
                className="text-xs font-medium text-gray-500 hover:text-red-600 disabled:opacity-50 transition-colors"
              >
                {sessionBusy === "others" ? "Ending…" : "End all others"}
              </button>
            )}
          </div>

          {sessionError && (
            <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2 mb-3">{sessionError}</p>
          )}

          {sessions.length === 0 ? (
            <p className="text-xs text-gray-400">No recorded sessions.</p>
          ) : (
            <div className="divide-y divide-gray-100">
              {sessions.map((s) => (
                <div key={s.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-sm text-gray-900 flex items-center gap-2">
                      {s.device}
                      {s.current && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 bg-emerald-50 ring-1 ring-emerald-200/60 rounded px-1.5 py-0.5">
                          This device
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {relativeTime(s.lastSeenAt)} · signed in{" "}
                      {new Date(s.createdAt).toLocaleDateString("en-CA")}
                    </p>
                  </div>
                  <button
                    onClick={() => endSession(s.id)}
                    disabled={sessionBusy !== null}
                    className="text-xs font-medium text-gray-500 hover:text-red-600 disabled:opacity-50 transition-colors shrink-0"
                  >
                    {sessionBusy === s.id ? "…" : s.current ? "Sign out" : "End"}
                  </button>
                </div>
              ))}
            </div>
          )}

          <p className="text-[11px] text-gray-400 mt-3">
            We record the browser and a one-way hash of the IP address — enough to tell
            your sessions apart, not enough to track where you are.
          </p>
        </section>
      </div>
    </div>
  );
}
