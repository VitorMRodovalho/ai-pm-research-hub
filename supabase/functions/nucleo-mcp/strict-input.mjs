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
