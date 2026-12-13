import { expect, it, vi } from 'vitest'
import { createRentalReader, readApprovedRental } from './approved-rental'
import { runSecurityGuard } from './security-guard'

const account = 'example-account'
const id = 'example-property'
const readRental = createRentalReader('f7b013027af7d34433f9007d36a553437a6f42263fc6de14c2413925fe1bcc19')
const rules = ['Exceção de teste']
const book = '- Unidade 401, quarto andar.\n- Posição solar leste.\n- Aluguel mensal: R$ 1.850, com condomínio incluso.'
const property = { id, rawStage: 'pronto', status: 'ativo', bookExtractedText: book }

function database(content = book) {
  const query = {
    from: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data: { content } }),
  }
  return { query, db: query as unknown as Parameters<typeof readRental>[0] }
}

it('valida conta, imóvel e documento oficial sem depender de busca semântica', async () => {
  const { query, db } = database()
  const result = await readRental(db, account, property, rules)
  expect(query.from).toHaveBeenCalledWith('ai_knowledge_documents')
  expect(query.eq.mock.calls).toEqual([['account_id', account], ['property_id', id], ['source_type', 'pdf_book']])
  expect(result?.facts).toEqual(book)
  const check = (responseText: string) => runSecurityGuard({
    responseText, property: { stage: 'pronto' }, transferRequired: false,
    allKnowledgeAndMemoryTexts: [book], officialPriceKnowledgeTexts: [result!.rent],
  }).violated
  expect(check('Sim, são R$ 1.850 por mês, com condomínio incluso.')).toBe(false)
  expect(check('Fica no 4º andar, unidade 401.')).toBe(false)
  expect(check('O valor é R$ 2.700.')).toBe(true)
})

it('usa o valor atualizado sem manter o preço antigo na regra', async () => {
  const updated = book.replace('1.850', '2.600')
  const result = await readRental(database(updated).db, account, { ...property, bookExtractedText: updated }, rules)
  expect(result?.rent).toContain('2.600')
  expect(result?.rent).not.toContain('1.850')
})

it('não consulta outras contas, imóveis, fichas inativas ou exceção revogada', async () => {
  const { query, db } = database()
  expect(await readRental(db, 'outra', property, rules)).toBeNull()
  expect(await readRental(db, account, { ...property, id: 'outro' }, rules)).toBeNull()
  expect(await readRental(db, account, { ...property, status: 'inativo' }, rules)).toBeNull()
  expect(await readRental(db, account, { ...property, rawStage: 'planta' }, rules)).toBeNull()
  expect(await readRental(db, account, property, [])).toBeNull()
  expect(await readApprovedRental(db, account, property, rules)).toBeNull()
  expect(query.from).not.toHaveBeenCalled()
})

it('recusa divergência, duplicidade e unidade antiga', async () => {
  expect(await readRental(database('outra ficha').db, account, property, rules)).toBeNull()
  for (const text of [book + '\n- Aluguel mensal: R$ 3.000.', book.replace('401', '807')]) {
    expect(await readRental(database(text).db, account, { ...property, bookExtractedText: text }, rules)).toBeNull()
  }
})
