/**
 * Diagnosis: P1 #12 — thinkingLevel runtime change has no effect.
 *
 * Permission selections apply through the control protocol. Model and effort
 * changes take effect through the next-turn spawn configuration, without
 * interrupting a running turn.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const settingsSource = readFileSync(
  resolve(__dirname, '../stores/settingsStore.ts'),
  'utf-8',
);

const runtimeSection = settingsSource.split('// --- Runtime mode switching via SDK control protocol ---')[1];
const inputSource = readFileSync(resolve(__dirname, '../components/chat/InputBar.tsx'), 'utf-8');

describe('runtime settings application', () => {
  it('has an explicit permission control path', () => {
    expect(runtimeSection).toContain('export function syncSessionModeToCLI');
  });

  it('applies explicit selections even when the saved mode is unchanged', () => {
    const setter = settingsSource.split('setSessionMode: (mode) => {')[1].split('setLocale:')[0];
    expect(setter).toContain('syncSessionModeToCLI(mode)');
    expect(setter).not.toContain('if (old !== mode) void syncSessionModeToCLI');
  });

  it('uses the control protocol without terminating the process', () => {
    expect(runtimeSection).toContain('bridge.setPermissionMode(stdinId, cliMode)');
    expect(runtimeSection).not.toContain('killSession');
  });

  it('resolves effort through next-turn spawn configuration', () => {
    expect(inputSource).toContain('thinking_level: spawnConfig.thinkingLevel');
    expect(inputSource).toContain('spawnConfigHash');
  });

  it('resolves model changes through next-turn spawn configuration', () => {
    expect(inputSource).toContain('model: spawnConfig.model');
    expect(inputSource).toContain('spawnConfigHash');
  });

  it('bridge.setModel exists but is never called from a watcher', () => {
    // Verify the capability exists in tauri-bridge but isn't wired up
    const bridgeSource = readFileSync(
      resolve(__dirname, '../lib/tauri-bridge.ts'),
      'utf-8',
    );
    expect(bridgeSource).toContain('setModel');

    // But settingsStore never imports or calls it
    expect(settingsSource).not.toContain('setModel');
  });

  it('CLAUDE_CODE_EFFORT_LEVEL is set at spawn time only (lib.rs)', () => {
    // This confirms the env var is process-lifetime scoped
    // We can't read Rust from vitest, but we can verify the TS side
    // doesn't have any runtime effort-level update mechanism

    // No sendControlRequest for effort/thinking in the entire hooks dir
    const hooksDir = resolve(__dirname, '../hooks');
    // useStreamProcessor is the main hooks file
    const processorSource = readFileSync(
      resolve(hooksDir, 'useStreamProcessor.ts'),
      'utf-8',
    );
    // Should not contain any runtime thinking level update
    expect(processorSource).not.toContain('set_thinking_level');
    expect(processorSource).not.toContain('setThinkingLevel');
    // (setThinkingLevel in settingsStore is a store setter, not a CLI command)
  });
});
