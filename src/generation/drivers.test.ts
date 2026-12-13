import { describe, expect, it } from 'vitest';
import { buildKlingVideoArgs, normalizeGenerationError } from './drivers';

describe('buildKlingVideoArgs', () => {
  it('requires generated audio for text-to-video', () => {
    const args = buildKlingVideoArgs({
      prompt: 'Fresh fade reveal with natural shop ambience and clipper sounds',
      outputDir: '/tmp/output',
      duration: '10',
      aspectRatio: '9:16',
    });

    expect(args).toContain('--sound');
    expect(args[args.indexOf('--sound') + 1]).toBe('on');
    expect(args).not.toContain('--image');
  });

  it('requires generated audio for image-to-video', () => {
    const args = buildKlingVideoArgs({
      prompt: 'Animate the shop scene with natural room tone',
      sourcePath: '/tmp/source.jpg',
      outputDir: '/tmp/output',
      duration: '10',
      aspectRatio: '9:16',
    });

    expect(args.slice(args.indexOf('--image'), args.indexOf('--image') + 2)).toEqual([
      '--image',
      '/tmp/source.jpg',
    ]);
    expect(args.slice(args.indexOf('--sound'), args.indexOf('--sound') + 2)).toEqual([
      '--sound',
      'on',
    ]);
  });
});

describe('normalizeGenerationError', () => {
  it('turns Kling insufficient-balance failures into an operator-facing message', () => {
    const error = new Error('Command failed: node video.mjs\nError: HTTP 429: {"code":1102,"message":"Account balance not enough","request_id":"abc-123"}');

    const normalized = normalizeGenerationError(error);

    expect(normalized.message).toBe(
      'Kling AI account balance is too low to create this video. Add Kling credits or switch to a non-Kling video provider, then try again. Kling request id: abc-123.',
    );
  });

  it('passes unrelated Error instances through unchanged', () => {
    const error = new Error('ffmpeg failed');

    expect(normalizeGenerationError(error)).toBe(error);
  });
});
