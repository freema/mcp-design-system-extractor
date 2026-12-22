import { describe, it, expect } from 'vitest';

import {
  mapStoriesToComponents,
  getComponentsArray,
  toCompactComponent,
  toCompactComponents,
  isDocsEntry,
  componentIdOf,
} from '../../../src/utils/story-mapper.js';

const story = (id: string, title: string, name: string) => ({ id, title, name });

const stories = {
  'components-button--primary': story('components-button--primary', 'Components/Button', 'Primary'),
  'components-button--secondary': story(
    'components-button--secondary',
    'Components/Button',
    'Secondary'
  ),
  'components-forms-input--default': story(
    'components-forms-input--default',
    'Components/Forms/Input',
    'Default'
  ),
  'alert--default': story('alert--default', 'Alert', 'Default'),
};

describe('mapStoriesToComponents', () => {
  it('groups stories by component and derives id, name and category', () => {
    const map = mapStoriesToComponents(stories);

    expect([...map.keys()].sort()).toEqual([
      'alert',
      'components-button',
      'components-forms-input',
    ]);

    const button = map.get('components-button')!;
    expect(button.id).toBe('components-button');
    expect(button.title).toBe('Components/Button');
    expect(button.category).toBe('Components');
    expect(button.stories).toHaveLength(2);

    const input = map.get('components-forms-input')!;
    expect(input.category).toBe('Components/Forms');
  });

  it('leaves category unset for a top-level story', () => {
    const alert = mapStoriesToComponents(stories).get('alert')!;

    expect(alert.name).toBe('Alert');
    expect(alert.category).toBeUndefined();
  });

  it('accepts an array as well as a keyed object', () => {
    const fromArray = mapStoriesToComponents(Object.values(stories));
    const fromObject = mapStoriesToComponents(stories);

    expect([...fromArray.keys()]).toEqual([...fromObject.keys()]);
  });

  it('applies the filter before grouping', () => {
    const map = mapStoriesToComponents(stories, {
      filterFn: (_story, _name, category) => category === 'Components',
    });

    expect([...map.keys()]).toEqual(['components-button']);
  });

  it('passes the derived name and category to the filter', () => {
    const seen: Array<[string, string | undefined]> = [];
    mapStoriesToComponents(stories, {
      filterFn: (_story, name, category) => {
        seen.push([name, category]);
        return false;
      },
    });

    expect(seen).toContainEqual(['Input', 'Components/Forms']);
    expect(seen).toContainEqual(['Alert', undefined]);
  });

  it('keeps same-named components from different paths apart', () => {
    // Keyed by the last title segment, these two merged into one entry that
    // carried the first one's id and both sets of stories.
    const collision = {
      a: story('core-button--default', 'Core/Button', 'Default'),
      b: story('legacy-button--default', 'Legacy/Button', 'Default'),
      c: story('legacy-button--ghost', 'Legacy/Button', 'Ghost'),
    };

    const map = mapStoriesToComponents(collision);

    expect([...map.keys()].sort()).toEqual(['core-button', 'legacy-button']);
    expect(map.get('core-button')!.stories).toHaveLength(1);
    expect(map.get('legacy-button')!.stories).toHaveLength(2);
    expect(getComponentsArray(map).map(c => c.name)).toEqual(['Button', 'Button']);
  });

  it('can still key by name or by lowercased title', () => {
    const collision = {
      a: story('core-button--default', 'Core/Button', 'Default'),
      b: story('legacy-button--default', 'Legacy/Button', 'Default'),
    };

    expect(mapStoriesToComponents(collision, { useComponentKey: 'name' }).size).toBe(1);
    expect(
      [...mapStoriesToComponents(collision, { useComponentKey: 'title' }).keys()].sort()
    ).toEqual(['core/button', 'legacy/button']);
  });

  it('leaves docs pages out of the stories and the variant count', () => {
    const withDocs = {
      docs: { ...story('avatar--docs', 'Avatar', 'Docs'), type: 'docs' },
      large: { ...story('avatar--large', 'Avatar', 'Large'), type: 'story' },
      intro: { ...story('intro--docs', 'Intro', 'Docs'), type: 'docs' },
    };

    const map = mapStoriesToComponents(withDocs);

    // "Intro" has only a docs page, so it is not a component.
    expect([...map.keys()]).toEqual(['avatar']);
    expect(toCompactComponent(map.get('avatar')!).variantCount).toBe(1);
  });

  it('falls back to the whole id when there is no variant suffix', () => {
    const map = mapStoriesToComponents([story('standalone', 'Standalone', 'Default')]);

    expect(map.get('standalone')!.id).toBe('standalone');
  });
});

describe('isDocsEntry and componentIdOf', () => {
  it('recognises docs entries by type only', () => {
    expect(isDocsEntry({ type: 'docs' })).toBe(true);
    expect(isDocsEntry({ type: 'story' })).toBe(false);
    // Pre-v7 indexes carry no type at all: everything in them is a story.
    expect(isDocsEntry({})).toBe(false);
    expect(isDocsEntry(undefined)).toBe(false);
  });

  it('takes the component part of a story id', () => {
    expect(componentIdOf('components-button--primary')).toBe('components-button');
    expect(componentIdOf('standalone')).toBe('standalone');
  });
});

describe('getComponentsArray', () => {
  it('sorts components by name', () => {
    const names = getComponentsArray(mapStoriesToComponents(stories)).map(c => c.name);

    expect(names).toEqual(['Alert', 'Button', 'Input']);
  });
});

describe('toCompactComponent', () => {
  it('replaces the story list with a count', () => {
    const button = mapStoriesToComponents(stories).get('components-button')!;

    expect(toCompactComponent(button)).toEqual({
      id: 'components-button',
      name: 'Button',
      title: 'Components/Button',
      category: 'Components',
      variantCount: 2,
    });
  });

  it('omits category when the component has none', () => {
    const alert = mapStoriesToComponents(stories).get('alert')!;

    expect(toCompactComponent(alert)).not.toHaveProperty('category');
  });

  it('reports zero variants when stories are missing', () => {
    const compact = toCompactComponent({ id: 'x', name: 'X', title: 'X' } as any);

    expect(compact.variantCount).toBe(0);
  });

  it('maps a whole array', () => {
    const components = getComponentsArray(mapStoriesToComponents(stories));

    expect(toCompactComponents(components).map(c => c.variantCount)).toEqual([1, 2, 1]);
  });
});
