declare module "turndown" {
  export default class TurndownService {
    constructor(options?: Record<string, unknown>);
    addRule(name: string, rule: {
      filter: string;
      replacement: (content: string, node: HTMLElement) => string;
    }): this;
    remove(tags: string[]): this;
    turndown(html: string): string;
  }
}
