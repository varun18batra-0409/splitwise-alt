import { lookCss, touchesOn, waxSeal, wordsAtOf, wordsSizeOf } from "@/lib/postcards/looks";
import { fitOf, type Fit } from "@/lib/postcards/format";
import { messageFit } from "@/lib/postcards/fit";
import { PRINT_PAD, PRINT_PAD_BOTTOM, SCRIM_ALPHA, SCRIM_HEIGHT, bandCqw, bandSide, marginInk, printBox, scrimTop, scrimWanted, titleSizeCqw, wordsOnMargin } from "@/lib/postcards/lettering";
import { ADDRESS_MIN_SCALE, addressLineScale, handOf, inkColor, paperTones, letteringOf, toneOf, postmarkSvg, printSvg, stampSvg, yearOfPostDate, WAVES_SVG } from "@/lib/postcards/catalog";

// A postcard, front and back, drawn at any width (sizes are in "cqw": a share of the card's width),
// so the same card works as a thumbnail, full screen, and as the picture sent on WhatsApp.

const GRAIN =
  "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 .2 0 0 0 0 .16 0 0 0 0 .1 0 0 0 .55 0'/></filter><rect width='160' height='160' filter='url(%23n)'/></svg>\")";

export type FrontProps = { front: string; photo?: string; words: string; lettering: string; tone?: string; look?: string; wordsAt?: string; wordsSize?: number; touches?: string; fit?: Fit | string; k: string; className?: string };

export function PostcardFront({ front, photo, words, lettering, tone = "white", look = "", wordsAt = "bottom", wordsSize = 100, touches = "", fit: fitProp = "full", k, className = "" }: FrontProps) {
  const fit = fitOf(fitProp);
  const l = letteringOf(lettering);
  const t = toneOf(tone);
  const at = wordsAtOf(wordsAt);
  const scale = wordsSizeOf(wordsSize) / 100;
  const filter = lookCss(look);
  const print = front.startsWith("print:") ? front.slice(6) : "";
  const img = !print ? photo || (front.startsWith("photo:") ? front.slice(6) : "") : "";
  const long = words.length > 11;
  const media = print ? (
    <div aria-hidden className="absolute inset-0 [&>svg]:h-full [&>svg]:w-full" style={{ filter }} data-print-svg dangerouslySetInnerHTML={{ __html: printSvg(print, k) }} />
  ) : img ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={img} alt="" className="absolute inset-0 h-full w-full object-cover" style={{ filter: filter === "none" ? "saturate(1.06) contrast(1.04)" : filter }} data-front-photo data-look={look || "none"} />
  ) : null;
  const caps = Boolean(l.caps);
  const title = titleSizeCqw(caps, long, scale);
  const margin = Boolean(words) && wordsOnMargin(fit);
  const band = margin ? bandCqw(title) : 0;
  const side = bandSide(at);
  // Light words over the photo get a soft dark scrim, only where the words are (never on the margin: there the words are on paper).
  const scrim = scrimWanted(fit, t.dark, Boolean(words)) ? (
    <span
      aria-hidden
      data-words-scrim
      className="pointer-events-none absolute inset-x-0"
      style={{
        top: `${scrimTop(at) * 100}%`,
        height: `${SCRIM_HEIGHT * 100}%`,
        background:
          at === "top"
            ? `linear-gradient(to bottom,rgba(0,0,0,${SCRIM_ALPHA}) 0%,rgba(0,0,0,${SCRIM_ALPHA}) 55%,rgba(0,0,0,0) 100%)`
            : at === "middle"
              ? `linear-gradient(to bottom,rgba(0,0,0,0) 0%,rgba(0,0,0,${SCRIM_ALPHA}) 30%,rgba(0,0,0,${SCRIM_ALPHA}) 70%,rgba(0,0,0,0) 100%)`
              : `linear-gradient(to top,rgba(0,0,0,${SCRIM_ALPHA}) 0%,rgba(0,0,0,${SCRIM_ALPHA}) 55%,rgba(0,0,0,0) 100%)`,
      }}
    />
  ) : null;
  const box = printBox(band, print ? 3 / 2 : 4 / 3);
  const ink = margin ? marginInk(t) : t.c;
  return (
    <div className={`relative aspect-[3/2] overflow-hidden rounded-[3px] bg-[#e9e2d4] text-white shadow-[0_1px_0_rgba(255,255,255,0.35)_inset,0_24px_48px_-18px_rgba(0,0,0,0.85),0_6px_14px_-6px_rgba(0,0,0,0.6)] [container-type:inline-size] ${className}`} data-postcard-front data-fit={fit}>
      {fit === "full" ? (
        <>
          {media}
          {scrim}
        </>
      ) : fit === "border" ? (
        // A white border: the picture sits inside a margin of paper. With words, the bottom (or top) margin is deeper and holds them.
        <>
          <span aria-hidden className="absolute inset-0 bg-[#f4f0e6]" />
          <div className={`absolute overflow-hidden ${margin ? "inset-x-[5%]" : "inset-[5%]"}`} style={margin ? { top: side === "top" ? `${band}cqw` : "5%", bottom: side === "top" ? "5%" : `${band}cqw` } : undefined} data-print-frame>
            {media}
          </div>
        </>
      ) : margin ? (
        // A taped print with words: the print sits in the room the words leave, and the words go on the card under it.
        <div className="absolute inset-x-0 flex items-center justify-center" style={{ height: `${box.area}cqw`, top: side === "top" ? `${band}cqw` : 0 }}>
          <div className="relative box-border bg-[#fbf8f1] shadow-[0_1.2cqw_3cqw_-1.2cqw_rgba(40,30,10,0.55)]" style={{ width: `${box.w}cqw`, transform: "rotate(-3deg)", padding: `${PRINT_PAD}cqw ${PRINT_PAD}cqw ${PRINT_PAD_BOTTOM}cqw` }} data-print-frame>
            <div className={`relative overflow-hidden ${print ? "aspect-[3/2]" : "aspect-[4/3]"}`}>{media}</div>
            <span aria-hidden className="absolute -top-[2.4cqw] left-1/2 block h-[4.6cqw] w-[16cqw] -translate-x-1/2 rotate-[-6deg] bg-[rgba(226,212,170,0.82)]" />
          </div>
        </div>
      ) : (
        // A taped print: a white-edged print, slightly tilted, held by a strip of tape, on the card's cream.
        <div className="absolute left-1/2 top-1/2 box-border w-[62cqw] bg-[#fbf8f1] shadow-[0_1.2cqw_3cqw_-1.2cqw_rgba(40,30,10,0.55)]" style={{ transform: "translate(-50%,-50%) rotate(-3deg)", padding: "1.6cqw 1.6cqw 6cqw" }} data-print-frame>
          <div className={`relative overflow-hidden ${print ? "aspect-[3/2]" : "aspect-[4/3]"}`}>{media}</div>
          <span aria-hidden className="absolute -top-[2.4cqw] left-1/2 block h-[4.6cqw] w-[16cqw] -translate-x-1/2 rotate-[-6deg] bg-[rgba(226,212,170,0.82)]" />
        </div>
      )}
      <span aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.2] mix-blend-multiply" style={{ backgroundImage: GRAIN }} />
      {fit === "full" && <span aria-hidden className="pointer-events-none absolute inset-[3.2%] border border-white/60" />}
      {words && (
        <div
          className={`pointer-events-none absolute inset-x-[6%] text-center ${margin ? `flex flex-col items-center justify-center ${side === "top" ? "top-0" : "bottom-0"}` : at === "top" ? "top-[9%]" : at === "middle" ? "top-1/2 -translate-y-1/2" : "bottom-[9%]"}`}
          data-words-at={at}
          data-words-margin={margin ? side : undefined}
          style={{ color: ink, height: margin ? `${band}cqw` : undefined, textShadow: margin ? "none" : t.dark ? "0 1px 14px rgba(255,255,255,0.45)" : "0 2px 18px rgba(0,0,0,0.35)" }}
          data-front-words
          data-tone={t.id}
        >
          <div
            className="font-sans text-[2.1cqw] font-semibold uppercase tracking-[0.34em] opacity-95"
            // The thin capitals get a close, soft shadow so a busy photo does not swallow them (the title keeps the wide glow).
            style={margin ? undefined : { textShadow: t.dark ? "0 0 3px rgba(255,255,255,0.7), 0 1px 10px rgba(255,255,255,0.5)" : "0 1px 3px rgba(0,0,0,0.55), 0 0 10px rgba(0,0,0,0.4)" }}
            data-greetings-kicker
          >
            Greetings from
          </div>
          <div
            className="leading-[0.95]"
            style={{
              fontFamily: `'${l.family}', Georgia, serif`,
              fontStyle: l.italic ? "italic" : undefined,
              letterSpacing: l.caps ? "0.06em" : "-0.01em",
              fontSize: `${title}cqw`,
            }}
          >
            {words}
          </div>
        </div>
      )}
      <Touches list={touchesOn(touches, "front")} k={k} />
    </div>
  );
}

export type BackProps = {
  message: string;
  hand: string;
  stamp: string;
  paper: string;
  ink?: string;
  touches?: string;
  seal?: string;
  address: string[];
  place: string;
  date: string;
  stampYear?: number; // the year on the stamp: the year the card was sent (read from `date` when not given)
  from: string;
  k: string;
  className?: string;
};

export function PostcardBack({ message, hand, stamp, paper, ink = "navy", touches = "", seal = "", address, place, date, stampYear, from, k, className = "" }: BackProps) {
  const h = handOf(hand);
  const pen = { fontFamily: `'${h.family}', cursive`, color: inkColor(ink) };
  const [p0, p1, p2] = paperTones(paper);
  const inner = (
    <>
      <span aria-hidden className="absolute inset-0" style={{ background: `radial-gradient(120% 90% at 0% 0%,${p0},${p1} 70%,${p2})` }} />
      <span className="absolute left-[6%] top-[7%] font-display text-[2.6cqw] uppercase tracking-[0.42em] text-[#6c6455]">Post card</span>
      <span aria-hidden className="absolute bottom-[10%] left-[56%] top-[22%] w-px bg-[#bfb39b]" />
      <div className="absolute bottom-[8%] left-[6%] top-[19%] w-[47%] overflow-hidden whitespace-pre-line leading-[1.28]" style={{ ...pen, fontSize: `${4.1 * h.size * messageFit(message, h.size).scale}cqw` }} data-back-message>
        {message}
        <span className="mt-[0.4em] block">— {from}</span>
      </div>
      <div aria-hidden className="absolute right-[5%] top-[30%] w-[34%] opacity-40 [&>svg]:h-auto [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: WAVES_SVG }} />
      <div aria-hidden className="absolute right-[21.5%] top-[9%] w-[14.5%] rotate-[-12deg] opacity-60 [&>svg]:h-auto [&>svg]:w-full" data-postmark dangerouslySetInnerHTML={{ __html: postmarkSvg(place || "Loopin", date, k) }} />
      <div aria-hidden className="absolute right-[6%] top-[7%] w-[13.5%] rotate-[2deg] drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.35)] [&>svg]:h-auto [&>svg]:w-full" data-stamp-svg dangerouslySetInnerHTML={{ __html: stampSvg(stamp, k, stampYear ?? yearOfPostDate(date)) }} />
      <div className="absolute bottom-[11%] left-[60%] right-[6%] flex flex-col gap-[2.6cqw]" style={{ ...pen, fontSize: `${3.7 * h.size}cqw` }} data-back-address>
        {[0, 1, 2].map((i) => (
          <span key={i} className={`block min-h-[1.15em] border-b border-[#bfb39b] pb-px ${addressLineScale((address[i] ?? "").length) <= ADDRESS_MIN_SCALE ? "break-words leading-[1.1]" : "overflow-hidden whitespace-nowrap"}`}>
            {/* Longer lines get smaller writing so the whole line fits (about 12 letters at full size). */}
            <span style={{ fontSize: `${addressLineScale((address[i] ?? "").length)}em` }}>{address[i] ?? ""}</span>
          </span>
        ))}
      </div>
      <Touches list={touchesOn(touches, "back")} k={k} seal={seal} initial={from} />
      <span aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.14] mix-blend-multiply" style={{ backgroundImage: GRAIN }} />
    </>
  );
  return (
    <div className={`relative aspect-[3/2] overflow-hidden rounded-[3px] text-[#2a2620] shadow-[0_24px_48px_-18px_rgba(0,0,0,0.85),0_6px_14px_-6px_rgba(0,0,0,0.6)] [container-type:inline-size] ${className}`} data-postcard-back data-paper={paper}>
      {paper === "airmail" ? (
        <>
          <span aria-hidden className="absolute inset-0 bg-[repeating-linear-gradient(135deg,#c8453a_0_12px,#fbf7ef_12px_22px,#2f5fa7_22px_34px,#fbf7ef_34px_44px)]" />
          <div className="absolute inset-[3.4%] overflow-hidden [container-type:inline-size]">{inner}</div>
        </>
      ) : (
        inner
      )}
    </div>
  );
}

export function Touches({ list, k, seal = "", initial = "" }: { list: ReturnType<typeof touchesOn>; k: string; seal?: string; initial?: string }) {
  return (
    <>
      {list.map((t) => (
        <span
          key={t.id}
          aria-hidden
          data-touch={t.id}
          className="pointer-events-none absolute drop-shadow-[0_1.5px_2px_rgba(0,0,0,0.35)] [&>svg]:h-auto [&>svg]:w-full"
          style={{ left: `${t.x * 100}%`, top: `${t.y * 100}%`, width: `${t.w * 100}%`, transform: `rotate(${t.rot}deg)` }}
          dangerouslySetInnerHTML={{ __html: t.id === "seal" ? waxSeal(seal, initial, `t${k}`) : t.svg.replace(/id="([a-z]+)"/g, `id="$1${k}"`).replace(/#([a-z]+)\)/g, `#$1${k})`).replace(/href="#([a-z]+)"/g, `href="#$1${k}"`) }}
        />
      ))}
    </>
  );
}
