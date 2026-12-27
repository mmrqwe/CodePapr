import { layout, type LayoutRequest } from './layout';

self.onmessage = ({ data }: MessageEvent<LayoutRequest>) => self.postMessage(layout(data));
