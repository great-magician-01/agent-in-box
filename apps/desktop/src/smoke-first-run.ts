import type { WebContents } from "electron";

// Runs only in the isolated directory-package smoke, never in installer smoke.
export async function smokeFirstRun(contents: WebContents, port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid fixture port");
  return contents.executeJavaScript(`(async () => {
    const until = async (read, stage) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const value = read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('First-run smoke stalled at ' + stage);
    };
    const control = id => until(() => document.querySelector('[data-testid="' + id + '"]:not(:disabled)'), id);
    const click = async id => (await control(id)).click();
    await click('onb-storage-next');
    if (!(await control('onb-vm-skip')).checked) throw new Error('Local provisioning should be opt-in');
    if (${process.env.AGENT_IN_BOX_SMOKE_SKIP_MODEL === "1"}) {
      await click('onb-skip-model');
      await until(() => document.querySelector('.dashboard'), 'workspace without model');
      return true;
    }
    await click('model-preset-custom');
    const url = await control('model-base-url');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(url, 'http://127.0.0.1:${port}/v1');
    url.dispatchEvent(new Event('input', {bubbles:true}));
    const noKey = await control('model-no-key');
    if (!noKey.checked) noKey.click();
    await click('model-discover-button');
    await click('model-discovered-item-0');
    if (!(await control('onb-vm-skip')).checked) throw new Error('Local provisioning should be opt-in');
    await click('model-validate-save');
    await until(() => document.querySelector('.dashboard'), 'workspace');
    return true;
  })()`);
}
