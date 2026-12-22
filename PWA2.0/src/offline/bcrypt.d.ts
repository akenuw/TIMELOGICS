declare module 'bcryptjs' {
  export function hash(value:string, salt:string):Promise<string>;
}
