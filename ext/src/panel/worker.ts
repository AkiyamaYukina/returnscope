/** Web Worker 入口：把求解放到后台线程，界面不卡顿 */
import { handle, type Request, type Reply } from './engine-core.ts';

const ctx = self as unknown as { onmessage: ((ev: MessageEvent<Request>) => void) | null; postMessage: (r: Reply, t?: Transferable[]) => void };
ctx.onmessage = (ev) => {
	void handle(ev.data, (r, transfer) => ctx.postMessage(r, transfer ?? []));
};
