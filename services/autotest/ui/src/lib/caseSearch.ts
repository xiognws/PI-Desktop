/**
 * 用例列表的文本搜索：名称 / 模块 / 标签 / 用例号，大小写不敏感。
 *
 * 空格分开的多个词是「都要命中」（AND），每个词可以落在不同字段上 —— 输入
 * 「高 发动机」能筛出模块是发动机、名字里带「高」的用例。空串（或只有空白）
 * 不过滤，调用方不用特判。
 */
export type SearchableCase = {
  id?: string | number
  name?: string
  title?: string
  module?: string
  tags?: string[] | string
  precondition?: string
}

function haystackOf(c: SearchableCase): string {
  const tags = Array.isArray(c.tags) ? c.tags.join(' ') : String(c.tags ?? '')
  return [c.name ?? '', c.title ?? '', c.module ?? '', tags, c.precondition ?? '', String(c.id ?? '')]
    .join(' ')
    .toLowerCase()
}

export function matchesCaseQuery(c: SearchableCase, query: string): boolean {
  const terms = String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (!terms.length) return true
  const haystack = haystackOf(c)
  return terms.every((term) => haystack.includes(term))
}
