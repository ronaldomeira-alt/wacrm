import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

// Vincula conta, imóvel, autorização e características sem publicar os dados.
// Alterar ou retirar a autorização desativa o complemento. O aluguel é dinâmico.
const approvedScope = '9749daeedbd692ebc09e2dfa88ff069d1d6b5e7886a6cdcf698f9c6af99f6304'

type Property = {
  id: string
  rawStage?: string | null
  status?: string | null
  bookExtractedText?: string | null
}

export function createRentalReader(scope: string) {
  return async function readRentalFacts(
    db: SupabaseClient,
    accountId: string,
    property: Property | null,
    rules: string[],
  ) {
    if (!property?.bookExtractedText || property.status !== 'ativo' ||
        property.rawStage !== 'pronto' || !rules.length) return null
    const lines = property.bookExtractedText.split(/\r?\n/).map(line => line.trim())
    const units = lines.filter(line => line.startsWith('- Unidade '))
    const positions = lines.filter(line => line.startsWith('- Posição solar '))
    if (units.length !== 1 || positions.length !== 1) return null
    const unit = units[0]
    const sun = positions[0]
    const approved = rules.some(rule => createHash('sha256')
      .update(JSON.stringify([accountId, property.id, rule, unit, sun]))
      .digest('hex') === scope)
    if (!approved) return null

    // Mesma sessão e políticas de acesso, inclusive no simulador. Exigir sincronia
    // da ficha com o documento oficial antes de autorizar qualquer preço.
    const { data, error } = await db.from('ai_knowledge_documents')
      .select('content')
      .eq('account_id', accountId)
      .eq('property_id', property.id)
      .eq('source_type', 'pdf_book')
      .maybeSingle()
    const book = data?.content
    if (error || typeof book !== 'string' || !book || book !== property.bookExtractedText) return null

    const rent = lines.filter(line => /^- Aluguel mensal:/i.test(line))
    if (rent.length !== 1 || !/^- Aluguel mensal: R\$ (?:[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d*)(?:,\d{2})?, com condomínio incluso\.$/.test(rent[0])) return null

    return {
      facts: [unit, sun, rent[0]].join('\n'),
      rent: rent[0],
    }
  }
}

export const readApprovedRental = createRentalReader(approvedScope)
