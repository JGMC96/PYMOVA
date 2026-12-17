// Nombre de quien vende en lo que ve el cliente (ticket impreso, reimpresión, devolución y
// recibo por correo): solo el nombre de pila, nunca los apellidos. Las pantallas internas de
// PYMOVA siguen con el nombre completo. Puro y sin dependencias, para la app, Deno y Vitest.
//
// El nombre llega en un solo campo (el del dependiente en el TPV o el del perfil), así que se
// sigue el orden español: nombre o nombres y después dos apellidos.
//   - Una palabra: tal cual («Lucía»).
//   - Las partículas de los apellidos van con la palabra siguiente («de la Fuente», «del Mar»).
//   - Cuatro piezas o más: todo menos las dos últimas, que son los apellidos
//     («María José García López» → «María José», «María del Mar Ruiz Gil» → «María del Mar»).
//   - Dos o tres piezas: la primera («Ana García» → «Ana», «Ana García López» → «Ana»), salvo los
//     nombres compuestos más comunes («María José García» → «María José») y los que llevan
//     «del Mar», «del Carmen»… («María del Mar García» → «María del Mar»).
// Si el dependiente se llama en el TPV solo por su nombre, sale tal cual.

const PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'san']);

/** Nombres compuestos habituales, en minúsculas y sin tildes (nombre + segundo nombre). */
const COMPOUND_NAMES = new Set([
  'maria jose', 'maria jesus', 'maria luisa', 'maria isabel', 'maria teresa', 'maria angeles',
  'maria pilar', 'maria carmen', 'maria dolores', 'maria rosa', 'maria elena', 'maria victoria',
  'maria antonia', 'maria cristina', 'maria eugenia', 'maria paz', 'maria luz', 'maria belen',
  'mari carmen', 'mari luz', 'mari paz', 'ana belen', 'ana maria', 'ana isabel', 'rosa maria',
  'jose luis', 'jose antonio', 'jose maria', 'jose manuel', 'jose miguel', 'jose ignacio',
  'jose carlos', 'jose javier', 'jose ramon', 'jose angel', 'jose francisco', 'jose vicente',
  'juan carlos', 'juan jose', 'juan antonio', 'juan manuel', 'juan luis', 'juan pablo',
  'juan francisco', 'juan ignacio', 'luis miguel', 'miguel angel', 'francisco javier',
  'francisco jose', 'pedro pablo', 'jesus maria',
]);

/** Segundas partes de nombre con partícula («María del Mar»), que no son apellidos. */
const NAME_COMPLEMENTS = new Set([
  'del mar', 'del carmen', 'del pilar', 'del rosario', 'del rocio', 'del valle', 'del consuelo',
  'del sol', 'de los angeles', 'de las nieves', 'de fatima', 'de lourdes', 'de la o',
]);

const SIN_NOMBRE = 'sin nombre';

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Agrupa las partículas («de», «del», «la»…) con la palabra que las sigue. */
function pieces(words: string[]): string[] {
  const out: string[] = [];
  let pending: string[] = [];
  for (const w of words) {
    if (PARTICLES.has(plain(w))) {
      pending.push(w);
      continue;
    }
    out.push([...pending, w].join(' '));
    pending = [];
  }
  if (pending.length) {
    if (out.length) out[out.length - 1] += ` ${pending.join(' ')}`;
    else out.push(pending.join(' '));
  }
  return out;
}

/** Nombre de pila para «Atendido por»; null si no hay nombre. */
export function sellerFirstName(full: string | null | undefined): string | null {
  const name = typeof full === 'string' ? full.replace(/\s+/g, ' ').trim() : '';
  if (!name || plain(name) === SIN_NOMBRE) return null;
  const words = name.split(' ');
  if (words.length === 1) return name;
  const p = pieces(words);
  if (p.length >= 4) return p.slice(0, p.length - 2).join(' ');
  if (p.length >= 2 && COMPOUND_NAMES.has(plain(`${p[0]} ${p[1]}`))) {
    return p.length === 2 ? name : `${p[0]} ${p[1]}`;
  }
  // «María del Mar García»: «del Mar» es parte del nombre; «Pedro de la Torre Ruiz», no.
  if (p.length <= 3 && NAME_COMPLEMENTS.has(plain(p[1]))) return `${p[0]} ${p[1]}`;
  return p[0];
}
