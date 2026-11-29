export function isContinueRequest(text: string): boolean {
  return /^(?:继续(?:吧|做|执行|任务)?|接着做|(?:please\s+)?continue|resume task)[\s.!。！]*$/iu.test(text.trim());
}
