import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Average CPU above this (over 10s) counts as hard work. */
const CPU_BUSY = 75;
/** Average GPU above this (over 10s) counts as gaming or rendering. llama-server idles at 0%. */
const GPU_BUSY = 40;

// Windows' own "should apps interrupt?" check (SHQueryUserNotificationState), then CPU averaged over 10s.
// States 2, 3, 4 and 7: a fullscreen app, a fullscreen Direct3D game, presentation mode, a fullscreen store app.
const SCRIPT = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Quns { [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state); }'
$s = 0; [void][Quns]::SHQueryUserNotificationState([ref]$s)
$c = (Get-Counter '\\Processor(_Total)\\% Processor Time' -SampleInterval 2 -MaxSamples 5).CounterSamples | Measure-Object -Property CookedValue -Average
"$s $([math]::Round($c.Average))"
`;

async function gpuAverage(): Promise<number> {
	const samples: number[] = [];
	for (let i = 0; i < 5; i++) {
		try {
			const { stdout } = await run('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits']);
			samples.push(Number(stdout.trim().split('\n')[0]) || 0);
		} catch {
			return 0; // no NVIDIA GPU or driver tool: ignore
		}
		await new Promise((r) => setTimeout(r, 2000));
	}
	return samples.reduce((a, b) => a + b, 0) / samples.length;
}

/** Why now is a bad time to run background work (gaming, presenting, heavy work), or null if it is fine. */
export async function busyReason(): Promise<string | null> {
	const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
	const [{ stdout }, gpu] = await Promise.all([
		run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true }),
		gpuAverage()
	]);
	const [state, cpu] = stdout.trim().split(/\s+/).map(Number);

	if ([2, 3, 4, 7].includes(state)) return 'a fullscreen app or game is open';
	if (gpu > GPU_BUSY) return `the GPU is busy (${Math.round(gpu)}%)`;
	if (cpu > CPU_BUSY) return `the CPU is busy (${cpu}%)`;
	return null;
}
