// Runs a November Rain email check right now (ignores the schedule and the busy check).
// Run: bun run briefing — needs llama-server running.
import { runBriefing } from '../src/lib/server/novemberRain.ts';

await runBriefing();
process.exit(0);
