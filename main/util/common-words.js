// Ordinary English words: the ones main/util/join-text.js may take back to
// lower case when a piece decoded on its own starts with one mid-sentence.
//
// Hand-picked everyday dictation vocabulary (function words, common verbs,
// adjectives, nouns and adverbs), then filtered: a word whose capitalised form
// is an entry of its own in the SCOWL word lists (/usr/share/dict
// american-english and british-english: a name, a place, a brand, a title,
// an element symbol) was dropped, unless it is plainly a common word first
// ("Good", "Long", "White" are surnames too). Words that are as often names
// ("will", "may", "mark", "bill", "rose", "apple", "nice") are left out on
// purpose: a capital the rule leaves alone costs nothing it didn't before.
// Single letters are never touched ("A", "I") and are not listed.

const COMMON_WORDS = new Set(
  `
about above accept access across act action actual actually add added address
adjust admit advance advice affect afraid after afternoon again against age
ago agree ahead air all allow allowed almost alone along already alright also
although always am amazing among amount an and angry animal annoying another
answer any anybody anymore anyone anything anyway anywhere apart apparently
appear apply appreciate approach area argue arm around arrange arrive article
as aside ask asked asking assume at attach attempt attention audio author
automatic automatically available average avoid aware away awesome awful back
backup bad badly bag balance ball bank base basic basically basis be bear beat
beautiful became because become bed been before began begin beginning behind
being believe below best better between beyond big bigger biggest bit black
blue board body book both bottom box boy break brief briefly bring broad
broken brother brought budget bug bugs build building built business busy but
button buttons buy by calendar call called calling came can cancel cannot
capital car card cards care careful carefully carry case catch cause caused
cell center central certain certainly chair chance change changed changes
changing chapter character charge chat cheap check checked checking child
children choice choose chosen city claim class clean clear clearly clever
click client close closed cloud code coffee cold collect color colour column
combine come comes comfortable coming command comment comments commit common
company compare comparison complete completely computer concern condition
confirm confused connect connection consider consistent contact content
context continue contract control conversation cool copy correct correctly
cost could couldn't count couple course cover crash crazy create created
current currently customer cut daily damage dangerous dark data date day days
dead deadline deal dear debug decent decide decided decision deep default
defined definitely delay delete deliver demo depend describe description
design desk detail detailed details develop development device did didn't die
difference different difficult digital dinner direction directly disable
discuss discussion display distance divide do doctor document does doesn't
doing don't done door double down draft draw dream dress drink drive drop
during each earlier early easier easily easy eat edge edit editor effect
effort eight either else email empty enable encourage end ended energy engine
enjoy enough enter entire entry environment equal equally error escape
especially essentially estimate even evening event ever every everybody
everyone everything exact exactly example except exist existing expect
expected expensive experience explain explanation express extend extra
extremely eye eyes face fact fail failed fair fairly fall family fancy far
fast fault favorite favourite fear feature feedback feel feeling felt few
fewer field fifteen fifth fifty fight figure file files fill final finally
financial find fine finish finished fire firmly first fit five fix fixed flat
flight floor flow fly focus folder follow following food foot for force
foreign forget form formal format forty forward found four frankly free fresh
friend friendly from front frozen full fully fun function funny further future
game gap gather gave general generally gently get gets getting gift girl give
given giving glad glass go goal goes going gold gone good got graph gray great
green grey ground group grow guess guide guys habit had hair half hand handle
hang happen happened happens happy harbor harbour hard hardly harm has hasn't
hate have haven't having he he's head health healthy hear heard heart heavy
held hello help her here hers herself hey hi hidden hide high higher highly
him himself his history hit hold hole holiday home honest honestly hopefully
horrible host hot hour hours house how however huge human hundred hungry hurry
hurt idea if ignore image imagine immediately impact important improve in
inbox include including increase indeed info information initial input inside
install instance instead intended interest interesting internal into invite
involved is isn't issue issues it it's item items its itself job join joke
judge jump just keep kept key keyboard kid kids kill kind kitchen knew know
knowledge known label lack language laptop large largely last late later
latest laugh launch layer lead learn learned least leave left legal length
less lesson let let's letter level lie life lift light like likely limit
limited line lines link list listen little live load local location lock logic
lonely long longer look looked looking looks loose lose lost lot lots loud
love lovely low lower luck lucky lunch machine made main mainly major make
makes making man manage manager manual many map market master match material
matter maximum maybe me meal mean means meant measure medium meet meeting
members memory mention menu merge mess message met middle might mild million
mind mine minimum minor minute minutes mirror missing mistake mix mode model
modern modify moment money month months mood more morning most mostly mother
motion mouse mouth move moved movie much multiple music must my myself name
narrow nature near nearly necessary neck need needed needs negative nervous
network neutral never new next nicely night nine ninety no nobody noise none
nor normal normally not note notes nothing notice novel now number numbers
obvious obviously occur odd of off offer office officially often oh okay old
older on once one ones online only onto open opened opinion opposite option
options or order original other others otherwise ought our ours out outcome
output outside over overall own owner package page pain paint pair panel paper
parent part particular partly party pass password past patient pattern pause
pay peace people perfect perfectly perhaps period person personal personally
phone photo phrase physical pick picture piece pink place plain plan planning
play please plenty plus pocket point polite poor popular position positive
possible possibly post potential power practice prefer prepare present press
pressure pretty previous previously price primary print priority private prize
probably problem problems process progress project proper properly protect
proud prove provide public pull purpose push put quality quarter question
questions quick quickly quiet quietly quite radio random range rarely rate
rather raw reach reaction read readable ready real realise reality realize
really rear reason reasonable recall receive recent recently recommend record
recover red reduce refer reference regular regularly relate related relatively
relax release reliable remain remember remind remote remove repeat replace
reply report request requests require required research reset resolve response
responsible rest restart result results return reverse review reviewed reviews
ride right ring room rough round route row rule run running safe safely said
salt same sample save saw say saying says scale scared schedule scheme school
score screen script search season seat second secret section secure security
see seem seemed seems seen select selected send sense sent separate serious
seriously server service set settings setup seven seventy several shall shape
share sharp she sheet shift ship shoot shop short shot should shoulder
shouldn't show showed shut sick side sign signal silent silly similar simple
simpler simply since single sit situation six size skill skip sleep slide
slight slightly slow slowly small smaller smart smell smile smooth so soft
software solid solution solve some somebody somehow someone something
sometimes somewhat somewhere song soon sorry sort sorted sound source space
spare speak speaker special speech speed spell spend split spot spread square
stable staff stage stand standard star start started starting state statement
status stay steady steal step stick stiff still stock stomach stop storage
store story straight strange street stress strict string strong structure
student study stuff style subject submit success successful such suddenly
suggest suggestion summary super supply support suppose sure surface surprise
surprised switch syntax system tab table tag take taken takes taking talk
talking tall task taste teach team tell temporary ten terms terrible test
tested testing tests text than thank thanks that that's the their them
themselves then there there's these they they're thick thin thing things think
thinking third thirty this those though thought thread three threw through
throw thus ticket tight time times tiny tired title to today together told
tomorrow tonight too took tool tools top topic total touch tough toward
towards track train transfer travel treat tree trial trick tried trip trouble
true truly trust truth try trying turn turned twelve twenty twice two type
typical typically ugly unable uncle unclear under understand understood
unfortunately unique unit unknown unless unlike until unusual up update
updated upon upper upset urgent us use used useful useless user users uses
using usual usually valid value various version very video view visible visit
voice vote wait wake walk want wanted wants warm warning was wash wasn't waste
watch water way ways we we're weak wear weather week weekend weeks weight
weird welcome well went were weren't wet what what's whatever wheel when where
whether which while white who whole whom whose why wide wife wild willing win
wind window wing winner winter wish with within without woman won't wonder
wonderful word words work worked working works world worry worse worst worth
would wouldn't wrap write writing written wrong yeah year years yellow yes
yesterday yet you you're younger your yours yourself zero
`
    .trim()
    .split(/\s+/)
);

module.exports = { COMMON_WORDS };
