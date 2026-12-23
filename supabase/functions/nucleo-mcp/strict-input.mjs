// #2113: chave que o schema nao declara vira erro de validacao.
//
// O z.object descarta em silencio o que nao conhece: quem chama com uma chave a mais, ou com o nome errado, recebe
// sucesso e o dado gravado fica plausivel e errado. Foi assim que a data efetiva de um desligamento e a janela de um
// gate de aprovacao se perderam. Aqui o `object` passa a ser o estrito, inclusive nos objetos aninhados.
//
// Ferramenta sem parametro continua tolerante: alguns clientes mandam um campo de enchimento quando nao ha o que
// preencher, e ali nao existe dado para perder.
export function comObjetoEstrito(zod) {
  return { ...zod, object: (shape = {}, params) => (Object.keys(shape).length ? zod.strictObject(shape, params) : zod.object(shape, params)) };
}

// #3419: a biblioteca valida a entrada ANTES de chamar a ferramenta, e quem grava o uso e a ferramenta. Sem isto, um
// cliente que erra toda chamada falha sem ninguem ver. Vai o tipo do erro e o nome do campo, nunca o valor.
const nomeSeguro = (k) => String(k).replace(/[^\w.-]/g, '?').slice(0, 40);

export function resumoDaRecusa(issues) {
  return 'input_validation: ' + issues.slice(0, 5).map((i) => {
    const onde = (i.path ?? []).map((p) => nomeSeguro(typeof p === 'object' ? p.key : p)).join('.');
    const chaves = i.code === 'unrecognized_keys' ? ` [${i.keys.slice(0, 5).map(nomeSeguro).join(', ')}]` : '';
    return `${nomeSeguro(i.code ?? 'invalid')}${onde ? ` em ${onde}` : ''}${chaves}`;
  }).join('; ');
}

// Observa a validacao que a biblioteca ja faz; o resultado devolvido e o mesmo, com ou sem falha no registro.
export function observarRecusa(schema, registrar) {
  const std = schema?.['~standard'];
  if (typeof std?.validate !== 'function') return;
  Object.defineProperty(schema, '~standard', { configurable: true, value: { ...std, validate: async (valor, opcoes) => {
    const r = await std.validate(valor, opcoes);
    if (r.issues) { try { await registrar(resumoDaRecusa(r.issues)); } catch { /* o registro nunca derruba a chamada */ } }
    return r;
  } } });
}
