export default (retry) => Math.min(60, 5 * 2 ** Math.min(retry, 4))
