import { ExternalLink, Heart, Sparkles, Waves } from "lucide-react";
import icon from "~/assets/icon.svg";

const POINTS = [
  {
    icon: Sparkles,
    text: "Rewritten from scratch",
    subtext:
      "4 years after Skip Silence 5 - sorry for making you wait! Faster, smarter and more reliable on every site",
  },
  {
    icon: Waves,
    text: "Better dynamic volume detection",
    subtext:
      "Hopefully no manual adjustments needed for most sites, ever again",
  },
  {
    icon: Heart,
    text: "Completely free!",
    subtext:
      "Thanks to all Skip Silence Plus supporters, I can keep this version free for everyone.",
  },
] as const;

/** One-time welcome overlay for new installs and upgrades. */
export function IntroModal({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-6 bg-card/95 px-6 backdrop-blur-sm">
      <img src={icon} className="size-16 rounded-lg" />

      <div className="flex items-center gap-2.5">
        <h2 className="text-2xl font-bold tracking-tight text-foreground">Skip Silence</h2>
        <span className="rounded-lg bg-gradient-to-br from-accent via-accent/80 to-primary p-[2.5px] shadow-accent/25">
          <span className="flex size-10 items-center justify-center rounded-[8px] bg-background">
            <span className="bg-gradient-to-br from-accent to-primary bg-clip-text text-3xl font-bold text-transparent">
              6
            </span>
          </span>
        </span>
      </div>

      <ul className="space-y-3">
        {POINTS.map(({ icon: Icon, text, subtext }) => (
          <li key={text} className="flex items-start gap-2.5">
            <Icon
              className="mt-0.5 size-3.5 shrink-0 text-accent"
              strokeWidth={2.25}
            />
            <div className="grid gap-1">
              <p className="leading-snug text-foreground">{text}</p>
              <p className="text-xs leading-snug text-muted-foreground">{subtext}</p>
            </div>
          </li>
        ))}
      </ul>

<a
        href="https://github.com/vantezzen/skip-silence/discussions/153"
        target="_blank"
        className="text-xs text-muted-foreground underline"
      >
        Read more or share feedback <ExternalLink className="inline size-3" />
      </a>

      <button
        onClick={onDismiss}
        className="w-full rounded-xl bg-gradient-to-br from-primary to-primary/80 py-2.5 text-sm font-semibold text-primary-foreground shadow-md shadow-primary/25 transition-transform active:scale-[0.98]"
      >
        Let's skip some silence
      </button>
    </div>
  );
}