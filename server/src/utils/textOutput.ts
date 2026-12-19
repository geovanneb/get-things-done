// Keep the task page's bounded read and the staged output check in sync.
export const TEXT_SAMPLE_BYTES = 4096;

export function hasTextInSample(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, TEXT_SAMPLE_BYTES)).toString('utf8').trim().length > 0;
}
