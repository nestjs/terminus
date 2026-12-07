import { ignoreErrors } from './ignoreErrors.js';

describe('ignoreErrors', () => {
  it.each([
    [
      'throws synchronously',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns a value', () => 'done'],
    ['resolves', () => Promise.resolve('done')],
  ])('resolves when fn %s', async (_, fn) => {
    await expect(ignoreErrors(fn)).resolves.toBeUndefined();
  });

  it('waits for fn to settle', async () => {
    let settled = false;
    await ignoreErrors(async () => {
      await Promise.resolve();
      settled = true;
    });
    expect(settled).toBe(true);
  });
});
