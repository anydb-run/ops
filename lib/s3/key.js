export const keyCheck = (pair) => {
  if (!Array.isArray(pair) || pair.length !== 2)
    throw Error('Invalid S3 credentials')
  for (const value of pair)
    if (typeof value !== 'string' || !value || /\s/.test(value))
      throw Error('Invalid S3 credentials')
  return pair
}
