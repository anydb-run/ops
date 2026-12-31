// ESA may reorder header operations or change the case of header names.
const headerKey = (list = []) =>
    JSON.stringify(
      list.map(({ Name, Operation }) => [Name.toLowerCase(), Operation]).sort()
    ),
  patch = (row, field_li) =>
    field_li.filter(([key, val]) =>
      key.endsWith('HeaderModification')
        ? headerKey(row?.[key]) !== headerKey(val)
        : String(row?.[key]) !== String(val)
    ),
  encode = ([key, value]) => [
    key,
    Array.isArray(value) ? JSON.stringify(value) : value
  ],
  write = async (call, site, apply, action, patch_li, id) => {
    if (!patch_li.length) return
    console.log('ESA ' + action + ' ' + patch_li.map(([key]) => key).join(', '))
    if (apply)
      await call(
        action,
        [...site, ...(id ? [['ConfigId', id]] : []), ...patch_li.map(encode)],
        'POST'
      )
  },
  rulePlan = (kind, row_li, field_li, name, rule) => {
    const prefix = kind === 'RoutineRoute' ? 'Route' : 'Rule',
      [row, duplicate] = row_li.filter((row) =>
        name ? row[prefix + 'Name'] === name : row.ConfigType === 'global'
      )
    if (duplicate || (row && !row.ConfigId))
      throw new Error('Ambiguous ' + kind)
    const desired_li = name
        ? [
            [prefix + 'Name', name],
            [prefix + 'Enable', 'on'],
            ['Rule', rule],
            ...field_li
          ]
        : field_li,
      patch_li = patch(row, desired_li)
    return [
      (row ? 'Update' : 'Create') + kind,
      name && patch_li.length ? desired_li : patch_li,
      row?.ConfigId
    ]
  }

export const ruleSync = async (call, site, apply, kind, ...rule_li) => {
    const action =
        kind === 'RoutineRoute' ? 'ListSiteRoutes' : 'List' + kind + 's',
      { Configs: row_li = [], TotalCount: count } = await call(action, site)
    if (row_li.length !== count) throw new Error('Incomplete ' + kind)
    const seen = new Set(),
      plan_li = rule_li.map(([field_li, name = '', rule]) => {
        if (seen.has(name)) throw new Error('Duplicate target for ' + kind)
        seen.add(name)
        return rulePlan(kind, row_li, field_li, name, rule)
      })
    for (const plan of plan_li) await write(call, site, apply, ...plan)
  },
  settingSync = async (call, site, apply, kind, key, value, from) => {
    const row = await call('Get' + kind, site)
    if (from !== undefined && row[key] !== from) return
    await write(call, site, apply, 'Update' + kind, patch(row, [[key, value]]))
  }
