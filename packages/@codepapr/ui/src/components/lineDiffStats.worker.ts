import { computeLineDiffStats } from '../utils/lineDiffStats';

self.onmessage = ({ data: [before, after] }: MessageEvent<[string, string]>) => {
  self.postMessage(computeLineDiffStats(before, after));
};
