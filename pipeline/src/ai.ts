import type { EditionDraft } from './editor';

/**
 * Optional: let a free-tier model write the briefing. Set GEMINI_API_KEY,
 * GROQ_API_KEY or both. Gemini is tried first and Groq second; if neither
 * gives usable text, the rule-based briefing is used and the paper still
 * prints. Every miss is logged with its reason so a silent fallback cannot
 * go unnoticed.
 */
interface Provider {
  name: string;
  model: string;
  write(prompt: string): Promise<string>;
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}${json?.error?.message ? `: ${String(json.error.message).slice(0, 160)}` : ''}`);
  return json;
}

function providers(): Provider[] {
  const list: Provider[] = [];
  const gemini = process.env.GEMINI_API_KEY;
  const groq = process.env.GROQ_API_KEY;
  if (gemini) {
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    list.push({
      name: 'Gemini',
      model,
      async write(prompt) {
        const json = await post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          { 'x-goog-api-key': gemini },
          { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4, maxOutputTokens: 800 } },
        );
        const candidate = json.candidates?.[0];
        const text = (candidate?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
        if (!text) throw new Error(`no text (finish reason ${candidate?.finishReason ?? 'unknown'})`);
        return text;
      },
    });
  }
  if (groq) {
    const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
    list.push({
      name: 'Groq',
      model,
      async write(prompt) {
        // gpt-oss models reason before they answer. With a small budget the reasoning used
        // every token and the answer came back empty, so keep reasoning short and leave room.
        const json = await post(
          'https://api.groq.com/openai/v1/chat/completions',
          { Authorization: `Bearer ${groq}` },
          {
            model,
            temperature: 0.4,
            max_completion_tokens: 1500,
            ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
            messages: [{ role: 'user', content: prompt }],
          },
        );
        const choice = json.choices?.[0];
        const text = choice?.message?.content ?? '';
        if (!text) throw new Error(`no text (finish reason ${choice?.finish_reason ?? 'unknown'})`);
        return text;
      },
    });
  }
  return list;
}

export function toParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 30)
    .slice(0, 3);
}

export async function aiBriefing(e: EditionDraft): Promise<{ paragraphs: string[]; by: string } | null> {
  const list = providers();
  if (!list.length) {
    console.log('  · AI briefing off: no GEMINI_API_KEY or GROQ_API_KEY set.');
    return null;
  }

  const facts = {
    lead: { title: e.lead.title, source: e.lead.source, note: e.lead.blurb },
    stories: e.stories.slice(0, 12).map((s) => ({ title: s.title, source: s.source, note: s.blurb })),
    repos: e.repos.slice(0, 6).map((r) => ({ name: r.name, stars: r.stars, gain: r.gain, about: r.description })),
    advisories: e.advisories.slice(0, 5).map((a) => ({ severity: a.severity, summary: a.summary })),
    jobs: { open: e.jobsTotal, new: e.jobsNew },
  };
  const prompt =
    `You are the desk editor of a developer newspaper writing the ${e.slot} briefing. ` +
    'Write exactly three short paragraphs of plain text, about 110 words in total, in a calm newspaper voice. ' +
    'Separate the paragraphs with a blank line. ' +
    'Use only the facts in the JSON below. Do not invent numbers, names, quotes or events. No markdown, no headings, no lists.\n\n' +
    JSON.stringify(facts);

  for (const p of list) {
    try {
      const paragraphs = toParagraphs(await p.write(prompt));
      if (paragraphs.length) {
        console.log(`  ✓ Briefing written by ${p.name} (${p.model}).`);
        return { paragraphs, by: p.model };
      }
      console.warn(`  ✗ ${p.name} briefing unusable: the reply had no paragraph longer than 30 characters.`);
    } catch (err) {
      console.warn(`  ✗ ${p.name} briefing failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.warn('  · Falling back to the rule-based briefing.');
  return null;
}
