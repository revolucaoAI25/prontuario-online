import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { supabase, must } from '../../lib/supabase.js';
import { useLoad } from '../../lib/hooks.js';
import { useToast } from '../../context/ToastContext.jsx';
import { loadProcedures } from '../../components/ProcedurePicker.jsx';

export function ProceduresTab() {
  const toast = useToast();
  const [name, setName] = useState('');
  const { data: procedures = [], reload } = useLoad(() => must(supabase.from('procedures').select('*').eq('archived', false).order('name')), []);
  const { data: defaultMonths } = useLoad(async () => {
    const row = await must(supabase.from('settings').select('value').eq('key', 'default_reminder_months').maybeSingle());
    return row?.value ?? 6;
  }, []);

  async function update(id, changes) {
    const { error } = await supabase.from('procedures').update(changes).eq('id', id);
    if (error) { toast.error(error); return false; }
    loadProcedures(true);
    reload();
    return true;
  }

  async function toggleReminder(p, on) {
    if (!(await update(p.id, { reminder_enabled: on }))) return;
    toast.info(on ? `Lembretes de "${p.name}" ligados.` : `Lembretes de "${p.name}" desligados; os pendentes foram cancelados.`);
  }

  async function add() {
    if (!name.trim()) return;
    const { error } = await supabase.from('procedures').insert({ name: name.trim() });
    if (error) return toast.error(error);
    setName('');
    loadProcedures(true);
    reload();
  }

  async function remove(p) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Apagar "${p.name}"?`)) return;
    const { data, error } = await supabase.rpc('delete_procedure', { p_id: p.id });
    if (error) return toast.error(error);
    toast.info(data === 'arquivado'
      ? `"${p.name}" já foi usado em atendimentos: saiu da lista, mas continua no histórico.`
      : `"${p.name}" apagado.`);
    loadProcedures(true);
    reload();
  }

  return (
    <div className="card">
      <div className="banner" style={{ margin: 14 }}>
        O lembrete de retorno é enviado esse número de meses depois do último atendimento em que o paciente <b>chegou</b> com o procedimento
        (contando também o histórico do FastClinic). Em branco = padrão ({defaultMonths} meses, ajustável em Ajustes → Lembretes).
        Desmarque <b>Lembrete</b> nos procedimentos que não devem receber lembrete.
      </div>
      <table className="table">
        <thead><tr><th>Procedimento</th><th style={{ width: 100 }}>Lembrete</th><th style={{ width: 170 }}>Retorno (meses)</th><th style={{ width: 90 }}>Ativo</th><th style={{ width: 60 }} /></tr></thead>
        <tbody>
          {procedures.map((p) => (
            <tr key={p.id} style={{ opacity: p.active ? 1 : 0.5 }}>
              <td>
                <input
                  className="input"
                  style={{ fontWeight: 600, maxWidth: 380 }}
                  defaultValue={p.name}
                  onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== p.name) update(p.id, { name: v }); else e.target.value = p.name; }}
                  onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                  aria-label={`Nome de ${p.name}`}
                />
              </td>
              <td>
                <input type="checkbox" checked={p.reminder_enabled} onChange={(e) => toggleReminder(p, e.target.checked)}
                  aria-label={`Lembrete de retorno de ${p.name}`} title={p.reminder_enabled ? 'Envia lembrete de retorno' : 'Não envia lembrete'} />
              </td>
              <td>
                <input
                  className="input"
                  type="number"
                  disabled={!p.reminder_enabled}
                  min="1"
                  max="60"
                  style={{ width: 100 }}
                  defaultValue={p.reminder_months ?? ''}
                  placeholder={String(defaultMonths ?? 6)}
                  onBlur={(e) => {
                    const v = e.target.value === '' ? null : Number(e.target.value);
                    if (v !== p.reminder_months) update(p.id, { reminder_months: v });
                  }}
                  aria-label={`Retorno de ${p.name}`}
                />
              </td>
              <td><input type="checkbox" checked={p.active} onChange={(e) => update(p.id, { active: e.target.checked })} aria-label={`${p.name} ativo`} /></td>
              <td><button type="button" className="icon-btn ghost" onClick={() => remove(p)} aria-label={`Apagar ${p.name}`} title="Apagar"><Trash2 /></button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ padding: 14 }}>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Novo procedimento" onKeyDown={(e) => e.key === 'Enter' && add()} />
        <button type="button" className="btn btn-primary" onClick={add}><Plus /> Adicionar</button>
      </div>
    </div>
  );
}
