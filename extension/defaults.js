export const DEFAULT_PORT = 17615;

// Sites where Claude is never allowed to act, even in a tab you shared.
// Each preset can be switched off on its own in the popup, and you can add your own sites.
export const PRESETS = [
  { id: "google", label: "Google sign-in", patterns: ["accounts.google.com"] },
  { id: "microsoft", label: "Microsoft sign-in", patterns: ["login.microsoftonline.com", "login.live.com"] },
  { id: "apple", label: "Apple ID", patterns: ["appleid.apple.com"] },
  { id: "paypal", label: "PayPal", patterns: ["*.paypal.com"] },
  { id: "stripe", label: "Stripe (dashboard and payment forms)", patterns: ["dashboard.stripe.com", "checkout.stripe.com", "js.stripe.com"] },
  { id: "gpay", label: "Google Pay", patterns: ["pay.google.com"] },
];

// presets that are on + the user's own sites  =>  the list that is enforced
export function effectiveDeny(denyOff = [], denyCustom = []) {
  const off = new Set(denyOff);
  return [...PRESETS.filter((p) => !off.has(p.id)).flatMap((p) => p.patterns), ...denyCustom.map((s) => String(s).trim().toLowerCase()).filter(Boolean)];
}

export function hostMatches(host, patterns) {
  return patterns.some((p) => {
    p = String(p).trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith("*.")) { const b = p.slice(2); return host === b || host.endsWith("." + b); }
    return host === p;
  });
}
