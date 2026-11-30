/**
 * A person's display name. Members may have only a first name; older records
 * made without a last name stored '.', which is not shown.
 */
function personName(person) {
  return [person?.firstName, person?.lastName]
    .filter((part) => typeof part === 'string' && part.trim() && part.trim() !== '.')
    .map((part) => part.trim()).join(' ');
}

module.exports = { personName };
