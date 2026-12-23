import { ValidationError } from '../lib/errors.js';

/**
 * Validate req.body, req.query, and/or req.params against Zod schemas.
 * Parsed (and coerced/trimmed) values replace the raw inputs so controllers
 * only ever operate on validated data.
 */
export function validate({ body, query, params } = {}) {
  return function validateRequest(req, _res, next) {
    const schemas = [
      ['params', params],
      ['query', query],
      ['body', body],
    ];

    const issues = [];

    for (const [location, schema] of schemas) {
      if (!schema) continue;

      const result = schema.safeParse(req[location]);
      if (!result.success) {
        for (const issue of result.error.issues) {
          issues.push({
            location,
            path: issue.path.join('.'),
            message: issue.message,
          });
        }
      } else {
        req[location] = result.data;
      }
    }

    if (issues.length > 0) {
      return next(new ValidationError('Request validation failed', issues));
    }

    return next();
  };
}
