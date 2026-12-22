import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  createStorybookClientStub,
  delegatingClient,
  type StorybookClientStub,
} from '../../helpers/storybook-fixture.js';

let stub: StorybookClientStub;
const constructed = vi.fn();

vi.mock('../../../src/utils/storybook-client.js', () => ({
  StorybookClient: vi.fn(function () {
    constructed();
    return delegatingClient(() => stub);
  }),
}));

const { getSharedStorybookClient, closeSharedStorybookClient } =
  await import('../../../src/utils/shared-client.js');
const tools = await import('../../../src/tools/index.js');

beforeEach(async () => {
  await closeSharedStorybookClient();
  stub = createStorybookClientStub();
  constructed.mockClear();
});

describe('shared Storybook client', () => {
  it('is one client for every tool and every call', async () => {
    // get_theme_info and get_component_dependencies used to build a client per
    // call, each with its own browser that nothing ever closed: three calls
    // left three extra Chrome processes behind.
    await tools.handleGetThemeInfo({});
    await tools.handleGetThemeInfo({});
    await tools.handleGetComponentDependencies({ componentId: 'alert--danger' });
    await tools.handleGetComponentDependencies({ componentId: 'alert--danger' });
    await tools.handleListComponents({});
    await tools.handleSearchComponents({ query: '*' });
    await tools.handleGetComponentHTML({ componentId: 'alert', variantsOnly: true });
    await tools.handleGetComponentHTML({ componentId: 'alert--danger', async: false });
    await tools.handleGetExternalCSS({ cssUrl: 'http://elsewhere.test/a.css' });

    expect(constructed).toHaveBeenCalledTimes(1);
  });

  it('hands back the same instance until it is closed', async () => {
    const first = getSharedStorybookClient();

    expect(getSharedStorybookClient()).toBe(first);
  });

  it('closes the client and starts a new one afterwards', async () => {
    getSharedStorybookClient();

    await closeSharedStorybookClient();
    expect(stub.close).toHaveBeenCalledTimes(1);

    getSharedStorybookClient();
    expect(constructed).toHaveBeenCalledTimes(2);
  });

  it('is a no-op to close when nothing was ever created', async () => {
    await closeSharedStorybookClient();

    expect(stub.close).not.toHaveBeenCalled();
    expect(constructed).not.toHaveBeenCalled();
  });
});
