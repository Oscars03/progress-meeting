import { UserError } from '../user-error';

/** Someone else wrote the row since it was read. The detail is for logs. */
export class ConflictError extends UserError {
  constructor(detail: string) {
    super('error.conflict', undefined, detail);
    this.name = 'ConflictError';
  }
}

export class NotFoundError extends UserError {
  constructor(detail: string) {
    super('error.notFound', undefined, detail);
    this.name = 'NotFoundError';
  }
}
