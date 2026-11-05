// Reporter de eventos para el corredor: escribe una línea JSON por prueba terminada y por resumen,
// a medida que ocurren, para que el resultado no dependa de leer el texto de la salida y quede
// lo escrito aunque el proceso muera. Lo que una prueba imprime no pasa por acá.
const firstLine = (text) => String(text ?? '').split('\n')[0].slice(0, 300);

export default async function* reporter(source) {
  const groups = new Map(); // por archivo: nombres de los grupos abiertos, por nivel
  for await (const { type, data } of source) {
    if (type === 'test:start') {
      const stack = groups.get(data.file) ?? [];
      stack[data.nesting] = data.name;
      stack.length = data.nesting + 1;
      groups.set(data.file, stack);
    } else if (type === 'test:pass' || type === 'test:fail') {
      const error = data.details?.error;
      const cause = error?.cause;
      yield `${JSON.stringify({
        type: type === 'test:pass' ? 'pass' : 'fail',
        name: data.name,
        path: (groups.get(data.file) ?? []).slice(0, data.nesting).join(' > '),
        kind: data.details?.type, // 'test' o 'suite'
        file: data.file,
        line: data.line,
        skip: data.skip !== undefined && data.skip !== false,
        todo: data.todo !== undefined && data.todo !== false,
        failureType: error?.failureType,
        exitCode: error?.exitCode ?? undefined,
        signal: error?.signal ?? undefined,
        cause: cause && { name: cause.name, code: cause.code, message: firstLine(cause.message ?? cause) },
      })}\n`;
    } else if (type === 'test:summary') {
      yield `${JSON.stringify({ type: 'summary', file: data.file, counts: data.counts })}\n`;
    }
  }
}
