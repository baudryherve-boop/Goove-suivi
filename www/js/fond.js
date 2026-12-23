'use strict';
// Recalcul du plan appli fermée. « Fond » est l'objet fourni par PacCalc.java : input() rend les mesures et le
// contexte (JSON), done(JSON) rend le plan ou { err }. Tout se fait au chargement, sans minuterie.
{
  let res;
  try { res = ppBackground(JSON.parse(window.Fond.input())); }
  catch (e) { res = { err: 'calcul : ' + (e && e.message || e) }; }
  window.Fond.done(JSON.stringify(res));
}
