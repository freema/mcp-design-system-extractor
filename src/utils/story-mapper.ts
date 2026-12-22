import { ComponentInfo } from '../types/storybook.js';

export interface CompactComponentInfo {
  id: string;
  name: string;
  title: string;
  category?: string;
  variantCount: number;
}

export interface StoryMappingOptions {
  filterFn?: ((story: any, componentName: string, category?: string) => boolean) | undefined;
  useComponentKey?: 'id' | 'name' | 'title' | undefined;
}

/**
 * Whether an index entry is a documentation page rather than a story.
 *
 * Since Storybook 7 `index.json` lists autodocs and MDX pages next to the
 * stories, marked `type: "docs"`. They render into `#storybook-docs`, never
 * into `#storybook-root`, so treating one as a story ends in a render timeout.
 */
export function isDocsEntry(entry: { type?: string } | null | undefined): boolean {
  return entry?.type === 'docs';
}

/** The part of a story id that names its component: `a-b--primary` -> `a-b`. */
export function componentIdOf(storyId: string): string {
  return storyId.split('--')[0] || storyId;
}

export function mapStoriesToComponents(
  stories: Record<string, any> | any[],
  options: StoryMappingOptions = {}
): Map<string, ComponentInfo> {
  const { filterFn, useComponentKey = 'id' } = options;
  const componentMap = new Map<string, ComponentInfo>();

  const storyArray = Array.isArray(stories) ? stories : Object.values(stories);

  storyArray.forEach(story => {
    // Docs pages are not variants of a component and must not be counted as
    // such; a title that has only a docs page is not a component at all.
    if (isDocsEntry(story)) {
      return;
    }

    const componentName = story.title.split('/').pop() || story.title;
    const categoryParts = story.title.split('/').slice(0, -1);
    const category = categoryParts.length > 0 ? categoryParts.join('/') : undefined;

    // Apply filter if provided
    if (filterFn && !filterFn(story, componentName, category)) {
      return;
    }

    // Key by the component id by default. The last title segment is not
    // unique: `Core/Button` and `Legacy/Button` are different components, and
    // keying by name merged them under whichever id came first.
    const componentId = componentIdOf(story.id);
    const mapKey =
      useComponentKey === 'title'
        ? story.title.toLowerCase()
        : useComponentKey === 'name'
          ? componentName
          : componentId;

    if (!componentMap.has(mapKey)) {
      const componentInfo: ComponentInfo = {
        id: componentId,
        name: componentName,
        title: story.title,
        stories: [],
      };

      if (category) {
        componentInfo.category = category;
      }

      componentMap.set(mapKey, componentInfo);
    }

    componentMap.get(mapKey)!.stories.push(story);
  });

  return componentMap;
}

export function getComponentsArray(componentMap: Map<string, ComponentInfo>): ComponentInfo[] {
  return Array.from(componentMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Convert full component info to compact format (smaller response size)
 */
export function toCompactComponent(component: ComponentInfo): CompactComponentInfo {
  return {
    id: component.id,
    name: component.name,
    title: component.title,
    ...(component.category && { category: component.category }),
    variantCount: component.stories?.length || 0,
  };
}

/**
 * Convert array of components to compact format
 */
export function toCompactComponents(components: ComponentInfo[]): CompactComponentInfo[] {
  return components.map(toCompactComponent);
}
