const MAX_PATH = 4

export default (path_li) =>
  Array.isArray(path_li) &&
  path_li.length <= MAX_PATH &&
  path_li.includes('/') &&
  new Set(path_li).size === path_li.length &&
  path_li.every(
    (path) =>
      typeof path === 'string' &&
      /^\/(?:[\w.-]+(?:\/[\w.-]+)*)?$/.test(path) &&
      !path.split('/').some((part) => part === '.' || part === '..')
  )
