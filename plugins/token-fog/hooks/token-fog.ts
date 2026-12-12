// Copyright 2026 Anthropic PBC
// Copyright 2026 bluegrass322
// SPDX-License-Identifier: Apache-2.0
//
// Modified by bluegrass322 from Anthropic's Token Weather mod:
// https://github.com/anthropics/claude-code-playground/tree/569c5283d9a0a7ee7938df85bb32e4f48cbb8c86/claude-code/mods/token-weather
// Changes: rewritten in TypeScript, and the weather forecast replaced with
// fog density as the measure of context window usage.

import type {
  BoxProps,
  Color,
  ElementConstructor,
  EngineInterface,
  On,
  Register,
  RenderElement,
  TextProps,
} from 'claude-code'

interface VisibilityBand {
  upTo: number
  icon: string
  word: string
  color: Color
}

const BARS = "▁▂▃▄▅▆▇█";
const HISTORY = 12;

const COMPACT_SOON: VisibilityBand = {
  upTo: Infinity,
  icon: "███",
  word: "Compact Soon",
  color: "#054952"
};
const VISIBILITY: VisibilityBand[] = [
  {
    upTo: 25,
    icon: "   ",
    word: "Clear",
    color: "#2DD4BF"
  },
  {
    upTo: 50,
    icon: "░░░",
    word: "Mist",
    color: "#1EBCBE"
  },
  {
    upTo: 75,
    icon: "▒▒▒",
    word: "Fog",
    color: "#0FA3BD"
  },
  {
    upTo: 90,
    icon: "▓▓▓",
    word: "Dense Fog",
    color: "#086776"
  },
  COMPACT_SOON,
];

interface Reading {
  tokens: number
  window: number
  percent: number
}

let readings: Reading[] = [];

export const register: Register = (on: On) => {
  on("session.start", async ($, event, next) => {
    // Runs the plugins beneath, then the engine's own behaviour
    const result = await next(event);

    // My own processing goes here
    readings = [];
    await takeReading($);

    // Hand back the result unchanged
    return result;
  });

  on("turn.complete", async ($, event, next) => {
    const result = await next(event);

    // Skip the reading when the turn belongs to a subagent
    if (event.agentId) {
      return result;
    }
    await takeReading($);

    return result;
  });

  on("ui.render", { component: "AbovePrompt" }, ($, event, next) => {
    const now = readings.at(-1);

    // Leave the band to the engine while a survey occupies it or no reading exists yet
    if (event.props.hasSurvey || !now) {
      return next(event);
    }

    const { Box, Text } = $.ui.resolve(event);
    return band(Box, Text, now, event.props.bodyColumns);
  });
};

const takeReading = async ($: EngineInterface) => {
  try {
    const { context } = await $.session.usage();

    if (!context || !context.window) {
      return;
    }

    const tokens = context.tokens ?? 0;
    const percent = Math.round(context.percent ?? (tokens / context.window) * 100);

    readings = readings.filter((r) => r.tokens > 0);
    readings.push({ tokens, window: context.window, percent })

    if (readings.length > HISTORY) {
      readings = readings.slice(-HISTORY);
    }

    $.ui.invalidate("ui.render");
  } catch {
    // No reading this turn; the band keeps the last one.
  }
};

const band = (
  Box: ElementConstructor<BoxProps>,
  Text: ElementConstructor<TextProps>,
  now: Reading,
  columns: number
): RenderElement => {
  const v = visibilityFor(now.percent);

  const parts = [
    Text({ color: v.color, bold: true, children: `${v.icon} ${v.word}` }),
    Text({ children: `  ${now.percent}% of context` }),
    Text({ dimColor: true, children: `  ${short(now.tokens)} / ${short(now.window)}` })
  ];

  if (columns >= 60) {
    parts.push(Text({ dimColor: true, children: "  last turns " }));
    parts.push(Text({ color: v.color, children: chart() }));
  }

  return Box({ flexDirection: "row", paddingX: 1, children: parts });
};

const chart = () => {
  const tallestBarIndex = BARS.length -1
  const busiestTokens = Math.max(...readings.map((r) => r.tokens), 1);

  const bars = readings.map((r) => {
    const heightRatio = r.tokens / busiestTokens;
    const scaleHeight = heightRatio * tallestBarIndex;
    const flooredHeight = Math.floor(scaleHeight);
    const barIndex = Math.min(tallestBarIndex, flooredHeight);

    return BARS[barIndex];
  })

  return bars.join("");
};

const short = (n: number) => {
  if (n >= 1_000_000) {
    const decimalPlaces = n % 1_000_000 === 0 ? 0 : 1;
    return `${(n / 1_000_000).toFixed(decimalPlaces)}M`
  }
  if (n >= 1_000) {
    const decimalPlaces = n % 1_000 === 0 ? 0 : 1;
    return `${(n / 1_000).toFixed(decimalPlaces)}k`;
  }

  return String(n);
};

const visibilityFor = (percent: Reading["percent"]) => {
  return VISIBILITY.find((band) => percent < band.upTo) ?? COMPACT_SOON;
};

