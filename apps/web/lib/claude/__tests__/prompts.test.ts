import { describe, expect, it } from 'vitest';
import { buildPhotoParsePrompt } from '../prompts';

describe('buildPhotoParsePrompt', () => {
  it('asks for the count region without requesting the retired appearance box', () => {
    const prompt = buildPhotoParsePrompt('nursing_home');

    expect(prompt).toContain('region_box');
    expect(prompt).not.toContain('appearance_box');
  });
});
