// Official agent brand SVGs fetched from @lobehub/icons-static-svg (MIT) and simple-icons (CC0).
import { BotIcon, UsersIcon } from "lucide-react";
import { useId, type ReactElement } from "react";
import ampSvg from "~/assets/agents/amp.svg";
import antigravitySvg from "~/assets/agents/antigravity.svg";
import claudeSvg from "~/assets/agents/claude.svg";
import clineSvg from "~/assets/agents/cline.svg";
import codebuddySvg from "~/assets/agents/codebuddy.svg";
import codexSvg from "~/assets/agents/codex.svg";
import copilotSvg from "~/assets/agents/copilot.svg";
import cursorSvg from "~/assets/agents/cursor.svg";
import deepseekSvg from "~/assets/agents/deepseek.svg";
import devinSvg from "~/assets/agents/devin.svg";
import geminiSvg from "~/assets/agents/gemini.svg";
import gooseSvg from "~/assets/agents/goose.svg";
import grokSvg from "~/assets/agents/grok.svg";
import kiloSvg from "~/assets/agents/kilo.svg";
import kiroSvg from "~/assets/agents/kiro.svg";
import qoderSvg from "~/assets/agents/qoder.svg";
import qwenCodeSvg from "~/assets/agents/qwen-code.svg";
import rovoSvg from "~/assets/agents/rovo.svg";
import traeSvg from "~/assets/agents/trae.svg";
import vibeSvg from "~/assets/agents/vibe.svg";
import { useT } from "~/i18n";
import { TEAM_AGENT_ID } from "~/lib/team";
import { cn } from "~/lib/utils";
import { useStore } from "~/state/store";

function ColorMark({
  src,
  rounded,
  className,
}: {
  src: string;
  rounded?: boolean;
  className?: string;
}) {
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      draggable={false}
      className={cn(
        "size-4 shrink-0 select-none object-contain",
        rounded && "rounded-[22%]",
        className,
      )}
    />
  );
}

function MaskMark({ src, className }: { src: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-4 shrink-0 bg-current", className)}
      style={{
        WebkitMaskImage: `url("${src}")`,
        WebkitMaskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
        WebkitMaskSize: "contain",
        maskImage: `url("${src}")`,
        maskRepeat: "no-repeat",
        maskPosition: "center",
        maskSize: "contain",
      }}
    />
  );
}

function KimiMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-4 shrink-0", className)}>
      <path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z" className="fill-[#2B8CFF] dark:fill-[#5FA8FF]" />
      <path
        d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"
        className="fill-foreground/86"
      />
    </svg>
  );
}

function PiMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-4 shrink-0", className)}>
      <path d="M1 1h16.5v11H12V6.5H1V1z" className="fill-[#F07167] dark:fill-[#F58B82]" />
      <path d="M1 6.5h5.5V12H12v5.5H6.5V23H1V6.5z" className="fill-[#2A9D8F] dark:fill-[#49C0B1]" />
      <path d="M17.5 12H23v11h-5.5V12z" className="fill-[#F4B942] dark:fill-[#F7C968]" />
    </svg>
  );
}

function OpenCodeMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-4 shrink-0", className)}>
      <rect x="8" y="6" width="8" height="12" className="fill-[#4f6482]/22 dark:fill-[#4a5568]/85" />
      <path
        fillRule="evenodd"
        d="M16 6H8v12h8V6zm4 16H4V2h16v20z"
        className="fill-foreground/88 dark:fill-[#eef2f8]"
      />
    </svg>
  );
}

function OmpMark({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg aria-hidden viewBox="8 11 48 48" className={cn("size-4 shrink-0", className)}>
      <defs>
        <linearGradient id={`${id}-top`} x1="10" y1="14" x2="54" y2="23" gradientUnits="userSpaceOnUse">
          <stop stopColor="#7C5CFF" />
          <stop offset="1" stopColor="#4F7CFF" />
        </linearGradient>
        <linearGradient id={`${id}-left`} x1="16" y1="23" x2="25" y2="45" gradientUnits="userSpaceOnUse">
          <stop stopColor="#22B8CF" />
          <stop offset="1" stopColor="#38BDF8" />
        </linearGradient>
        <linearGradient id={`${id}-right`} x1="34" y1="23" x2="43" y2="56" gradientUnits="userSpaceOnUse">
          <stop stopColor="#F46B8A" />
          <stop offset="1" stopColor="#FB923C" />
        </linearGradient>
      </defs>
      <path d="M10 14h44v9H10z" fill={`url(#${id}-top)`} />
      <path d="M16 23h9v22h-9z" fill={`url(#${id}-left)`} />
      <path d="M34 23h9v33h-9z" fill={`url(#${id}-right)`} />
    </svg>
  );
}

function DroidMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-4 shrink-0 fill-none stroke-[#10B981] dark:stroke-[#34D399]", className)} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="7" width="14" height="11" rx="3" />
      <path d="M9 4.5v2.5M15 4.5v2.5M9.5 12h.01M14.5 12h.01" />
    </svg>
  );
}

function AuggieMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-4 shrink-0 fill-none stroke-foreground/78", className)} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 18.5 12 4.5l6.5 14M8.2 13.5h7.6" />
    </svg>
  );
}

const marks: Record<string, (props: { className?: string }) => ReactElement> = {
  codex: ({ className }) => (
    <MaskMark
      src={codexSvg}
      className={cn("bg-linear-to-b from-[#7C93FF] to-[#465AF7] dark:from-[#92A6FF] dark:to-[#5C72FF]", className)}
    />
  ),
  claude: ({ className }) => <ColorMark src={claudeSvg} className={className} />,
  antigravity: ({ className }) => <ColorMark src={antigravitySvg} className={className} />,
  devin: ({ className }) => <ColorMark src={devinSvg} className={className} />,
  kiro: ({ className }) => <ColorMark src={kiroSvg} rounded className={className} />,
  gemini: ({ className }) => <ColorMark src={geminiSvg} className={className} />,
  opencode: OpenCodeMark,
  cursor: ({ className }) => <ColorMark src={cursorSvg} className={className} />,
  copilot: ({ className }) => (
    <MaskMark
      src={copilotSvg}
      className={cn("bg-linear-to-b from-[#4E9AF1] to-[#3B66D6] dark:from-[#70B0FF] dark:to-[#5882EB]", className)}
    />
  ),
  goose: ({ className }) => (
    <MaskMark src={gooseSvg} className={cn("bg-linear-to-b from-foreground/90 to-foreground/62", className)} />
  ),
  cline: ({ className }) => (
    <MaskMark src={clineSvg} className={cn("bg-linear-to-b from-foreground/90 to-foreground/62", className)} />
  ),
  kimi: KimiMark,
  "qwen-code": ({ className }) => <ColorMark src={qwenCodeSvg} className={className} />,
  droid: DroidMark,
  amp: ({ className }) => <ColorMark src={ampSvg} className={className} />,
  auggie: AuggieMark,
  vibe: ({ className }) => <ColorMark src={vibeSvg} className={className} />,
  kilo: ({ className }) => (
    <MaskMark
      src={kiloSvg}
      className={cn("bg-linear-to-b from-[#F25C7E] to-[#C9345D] dark:from-[#FF7D9A] dark:to-[#DE4B74]", className)}
    />
  ),
  grok: ({ className }) => (
    <MaskMark src={grokSvg} className={cn("bg-linear-to-b from-foreground/90 to-foreground/62", className)} />
  ),
  deepseek: ({ className }) => <ColorMark src={deepseekSvg} className={className} />,
  codebuddy: ({ className }) => <ColorMark src={codebuddySvg} rounded className={className} />,
  pi: PiMark,
  omp: OmpMark,
  "qoder-cn": ({ className }) => <ColorMark src={qoderSvg} className={className} />,
  qoder: ({ className }) => <ColorMark src={qoderSvg} className={className} />,
  trae: ({ className }) => <ColorMark src={traeSvg} className={className} />,
  rovo: ({ className }) => (
    <MaskMark
      src={rovoSvg}
      className={cn("bg-linear-to-b from-[#388BFF] to-[#1E54D4] dark:from-[#64A6FF] dark:to-[#4178EE]", className)}
    />
  ),
};

/** The name of an agent, or of a multi-agent session. */
export function useAgentName(agentId: string) {
  const t = useT();
  const name = useStore((s) => s.agents.find((agent) => agent.id === agentId)?.name);
  return agentId === TEAM_AGENT_ID ? t("team.name") : (name ?? agentId);
}

export function AgentIcon({ agentId, className }: { agentId: string; className?: string }) {
  const Mark = marks[agentId];
  const customIcon = useStore((s) =>
    Mark ? null : (s.settings?.customAcpAgents.find((agent) => agent.id === agentId)?.icon ?? null),
  );
  if (agentId === TEAM_AGENT_ID) return <UsersIcon aria-hidden className={cn("size-4 shrink-0 text-foreground/65", className)} />;
  if (Mark) return <Mark className={className} />;
  if (customIcon && customIcon.startsWith("data:image/")) {
    return <ColorMark src={customIcon} rounded className={className} />;
  }
  return <BotIcon aria-hidden className={cn("size-4 shrink-0 text-foreground/65", className)} />;
}
