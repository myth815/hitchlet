declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(
      target: HTMLElement,
      url: string,
      options: {
        credentials: { username: string; password: string };
      },
    );
    scaleViewport: boolean;
    resizeSession: boolean;
    disconnect(): void;
    focus(): void;
  }
}
