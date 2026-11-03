export function isEmpty(param: any): boolean {
  if (param === null || param === undefined) {
    return true
  }

  if (typeof param === 'string' && param.trim() === '') {
    return true
  }

  if (Array.isArray(param) && param.length === 0) {
    return true
  }

  if (typeof param === 'object' && Object.keys(param).length === 0) {
    return true
  }

  return false
}

