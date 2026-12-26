import posthtml from 'posthtml'
import beautify from 'js-beautify'

export interface FormatHtmlOptions {
  html: string
  keepStyles?: boolean
  maxAttrLen?: number
  maxContentLen?: number
}

export async function formatHtmlForPrompt({
  html,
  keepStyles = false,
  maxAttrLen = 200,
  maxContentLen = 500,
}: FormatHtmlOptions) {
  const tagsToRemove = ['hint', 'style', 'link', 'script', 'meta', 'noscript', 'svg', 'head']

  const attributesToKeep = [
    // Standard descriptive attributes
    'label',
    'title',
    'alt',
    'href',
    'name',
    'value',
    'checked',
    'placeholder',
    'type',
    'role',
    'target',
    // Descriptive aria attributes (text content)
    'aria-label',
    'aria-placeholder',
    'aria-valuetext',
    'aria-roledescription',
    // Useful aria state attributes
    'aria-hidden',
    'aria-expanded',
    'aria-checked',
    'aria-selected',
    'aria-disabled',
    'aria-pressed',
    'aria-required',
    'aria-current',
    // Test IDs (data-testid, data-test, data-cy, data-qa are covered by data-* prefix)
    'testid',
    'test-id',
    'tid',
    'qa',
    'qa-id',
    'e2e',
    'e2e-id',
    'automation-id',
    'automationid',
    'selenium',
    'pw',
    'vimium-label',
    // Conditionally added: 'style', 'class'
  ]

  if (keepStyles) {
    attributesToKeep.push('style', 'class')
  }

  const truncate = (str: string, maxLen: number): string => {
    if (str.length <= maxLen) return str
    const remaining = str.length - maxLen
    return str.slice(0, maxLen) + `...${remaining} more characters`
  }

  // Create a custom plugin to remove tags and filter attributes
  const removeTagsAndAttrsPlugin = () => {
    return (tree) => {
      // Remove comments at root level
      tree = tree.filter((item) => {
        if (typeof item === 'string') {
          const trimmed = item.trim()
          return !(trimmed.startsWith('<!--') && trimmed.endsWith('-->'))
        }
        return true
      })

      // Process each node recursively
      const processNode = (node) => {
        if (typeof node === 'string') {
          // Truncate text content
          const trimmed = node.trim()
          if (trimmed.length === 0) return node
          return truncate(node, maxContentLen)
        }

        // Remove unwanted tags
        if (node.tag && tagsToRemove.includes(node.tag.toLowerCase())) {
          return null
        }

        // Filter attributes
        if (node.attrs) {
          const newAttrs: typeof node.attrs = {}
          for (const [attr, value] of Object.entries(node.attrs)) {
            const shouldKeep = attr.startsWith('data-') || attributesToKeep.includes(attr)

            if (shouldKeep) {
              // Truncate attribute values
              newAttrs[attr] = typeof value === 'string' ? truncate(value, maxAttrLen) : value
            }
          }
          node.attrs = newAttrs
        }

        // Process content recursively
        if (node.content && Array.isArray(node.content)) {
          node.content = node.content.map(processNode).filter((item) => {
            if (item === null) return false
            if (typeof item === 'string') {
              const trimmed = item.trim()
              return !(trimmed.startsWith('<!--') && trimmed.endsWith('-->'))
            }
            return true
          })
        }

        return node
      }

      // Process all root nodes
      return tree.map(processNode).filter((item) => item !== null)
    }
  }

  // Plugin to remove aria-hidden="true" subtrees entirely
  // These are hidden from assistive tech and usually decorative
  const removeAriaHiddenPlugin = () => {
    return (tree) => {
      const processNode = (node) => {
        if (typeof node === 'string') return node
        if (!node.tag) return node

        // Remove if aria-hidden="true"
        if (node.attrs?.['aria-hidden'] === 'true') {
          return null
        }

        // Process children recursively
        if (node.content && Array.isArray(node.content)) {
          node.content = node.content.map(processNode).filter((item) => item !== null)
        }

        return node
      }

      return tree.map(processNode).filter((item) => item !== null)
    }
  }

  // Plugin to remove images with empty alt text (purely decorative)
  // Runs before decorative subtree pruning so containers become empty
  const removeEmptyAltImagesPlugin = () => {
    return (tree) => {
      const processNode = (node) => {
        if (typeof node === 'string') return node
        if (!node.tag) return node

        // Remove img with empty or missing alt
        if (node.tag.toLowerCase() === 'img') {
          const alt = node.attrs?.alt
          if (alt === '' || alt === undefined) {
            return null
          }
        }

        // Process children recursively
        if (node.content && Array.isArray(node.content)) {
          node.content = node.content.map(processNode).filter((item) => item !== null)
        }

        return node
      }

      return tree.map(processNode).filter((item) => item !== null)
    }
  }

  // Plugin to remove decorative subtrees that have no useful content for agents
  // A subtree is decorative if it has:
  // - No text content (leaf text nodes)
  // - No actionable elements with meaningful attributes
  const removeDecorativeSubtreesPlugin = () => {
    const actionableTags = new Set(['button', 'a', 'input', 'select', 'textarea'])
    const meaningfulAttrs = ['aria-label', 'title', 'alt', 'value', 'placeholder', 'href', 'name']
    const formTags = new Set(['input', 'select', 'textarea'])
    const semanticTags = new Set(['html', 'body', 'main', 'header', 'footer', 'nav', 'section', 'article', 'aside'])

    return (tree) => {
      const processNode = (node): { node: any; useful: boolean } => {
        if (typeof node === 'string') {
          return { node, useful: node.trim().length > 0 }
        }
        if (!node.tag) {
          return { node, useful: false }
        }

        let hasUsefulChild = false
        if (node.content && Array.isArray(node.content)) {
          const nextContent: any[] = []
          for (const child of node.content) {
            const res = processNode(child)
            if (res.node !== null) {
              nextContent.push(res.node)
              if (res.useful) {
                hasUsefulChild = true
              }
            }
          }
          node.content = nextContent
        }

        const tag = node.tag.toLowerCase()
        let ownUseful = false
        if (formTags.has(tag)) {
          ownUseful = true
        } else if (tag === 'img') {
          const alt = node.attrs?.alt
          if (typeof alt === 'string' && alt.trim().length > 0) {
            ownUseful = true
          }
        } else if (actionableTags.has(tag) && node.attrs) {
          for (const attr of meaningfulAttrs) {
            const value = node.attrs[attr]
            if (typeof value === 'string' && value.trim().length > 0) {
              ownUseful = true
              break
            }
          }
        }

        const useful = ownUseful || hasUsefulChild
        if (semanticTags.has(tag)) {
          return { node, useful }
        }
        if (!useful) {
          return { node: null, useful: false }
        }
        return { node, useful: true }
      }

      const nextTree: any[] = []
      for (const item of tree) {
        const res = processNode(item)
        if (res.node !== null) {
          nextTree.push(res.node)
        }
      }
      return nextTree
    }
  }

  // Plugin to unwrap unnecessary nested wrapper elements in a single bottom-up pass
  // e.g., <div><div><div><p>text</p></div></div></div> -> <p>text</p>
  const unwrapNestedWrappersPlugin = () => {
    return (tree) => {
      const isWhitespaceOnly = (node) => {
        return typeof node === 'string' && node.trim().length === 0
      }

      const hasNoAttrs = (node) => {
        return !node.attrs || Object.keys(node.attrs).length === 0
      }

      const unwrapNode = (node) => {
        if (typeof node === 'string') return node
        if (!node.tag) return node

        // First, recursively process children so any nested wrappers inside are already unwrapped
        if (node.content && Array.isArray(node.content)) {
          node.content = node.content.map(unwrapNode)
        }

        // Check if this node is an unnecessary wrapper:
        // - has no attributes
        // - has exactly one non-whitespace child that is an element
        if (hasNoAttrs(node) && node.content && Array.isArray(node.content)) {
          let onlyChild: any = null
          let nonWhitespaceCount = 0
          for (const c of node.content) {
            if (!isWhitespaceOnly(c)) {
              nonWhitespaceCount += 1
              onlyChild = c
              if (nonWhitespaceCount > 1) break
            }
          }

          if (nonWhitespaceCount === 1 && typeof onlyChild !== 'string' && onlyChild.tag) {
            return onlyChild
          }
        }

        return node
      }

      return tree.map(unwrapNode)
    }
  }

  // Plugin to remove empty elements (no attrs, no content) in a single bottom-up pass
  const removeEmptyElementsPlugin = () => {
    return (tree) => {
      const isEmptyElement = (node) => {
        if (typeof node === 'string') return false
        if (!node.tag) return false
        const hasAttrs = node.attrs && Object.keys(node.attrs).length > 0
        const hasContent =
          node.content && node.content.some((c) => (typeof c === 'string' ? c.trim().length > 0 : true))
        return !hasAttrs && !hasContent
      }

      const removeEmpty = (content) => {
        if (!content || !Array.isArray(content)) return content

        const next: any[] = []
        for (const node of content) {
          if (typeof node === 'string') {
            next.push(node)
            continue
          }
          if (node.content) {
            node.content = removeEmpty(node.content)
          }
          if (!isEmptyElement(node)) {
            next.push(node)
          }
        }
        return next
      }

      return removeEmpty(tree)
    }
  }

  // Process HTML
  const processor = posthtml()
    .use(removeTagsAndAttrsPlugin())
    .use(removeAriaHiddenPlugin())
    .use(removeEmptyAltImagesPlugin())
    .use(removeDecorativeSubtreesPlugin())
    .use(removeEmptyElementsPlugin())
    .use(unwrapNestedWrappersPlugin())

  // Process with await
  const result = await processor.process(html)

  return beautify.html(result.html, {
    indent_size: 1,
    preserve_newlines: false,
    wrap_line_length: 0,
    extra_liners: [],
    inline: [],
    end_with_newline: true,
  })
}
