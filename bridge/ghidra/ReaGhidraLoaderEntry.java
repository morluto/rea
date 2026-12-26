import ghidra.app.util.bin.ByteProvider;
import ghidra.app.util.bin.FileBytesProvider;
import ghidra.app.util.bin.format.elf.ElfDynamicTable;
import ghidra.app.util.bin.format.elf.ElfDynamicType;
import ghidra.app.util.bin.format.elf.ElfHeader;
import ghidra.app.util.bin.format.elf.ElfSectionHeader;
import ghidra.app.util.bin.format.elf.ElfSectionHeaderConstants;
import ghidra.app.util.bin.format.elf.ElfSymbol;
import ghidra.app.util.bin.format.elf.ElfSymbolTable;
import ghidra.app.util.bin.format.macho.MachHeader;
import ghidra.app.util.bin.format.macho.commands.DyldExportsTrieCommand;
import ghidra.app.util.bin.format.macho.commands.DyldInfoCommand;
import ghidra.app.util.bin.format.macho.commands.SymbolTableCommand;
import ghidra.app.util.bin.format.pe.DataDirectory;
import ghidra.app.util.bin.format.pe.ExportDataDirectory;
import ghidra.app.util.bin.format.pe.FileHeader;
import ghidra.app.util.bin.format.pe.NTHeader;
import ghidra.app.util.bin.format.pe.OptionalHeader;
import ghidra.app.util.bin.format.pe.PortableExecutable;
import ghidra.app.util.bin.format.pe.PortableExecutable.SectionLayout;
import ghidra.app.util.bin.format.pe.debug.DebugCOFFSymbol;
import ghidra.app.util.opinion.ElfLoader;
import ghidra.app.util.opinion.MachoLoader;
import ghidra.app.util.opinion.PeLoader;
import ghidra.program.database.mem.FileBytes;
import java.util.HashSet;
import java.util.Set;

final class ReaGhidraLoaderEntry {
  static final String NAME = "entry";
  static final String ROLE = "entry-point";

  private ReaGhidraLoaderEntry() {}

  static boolean artifactLacksName(String format, FileBytes source) {
    try (ByteProvider provider = new FileBytesProvider(source)) {
      Set<String> names = switch (format == null ? "" : format) {
        case ElfLoader.ELF_NAME -> elfNames(provider);
        case PeLoader.PE_NAME -> peNames(provider);
        case MachoLoader.MACH_O_NAME -> machoNames(provider);
        default -> null;
      };
      return names != null && !names.contains(NAME);
    }
    catch (Exception unreadable) {
      return false;
    }
  }

  private static Set<String> elfNames(ByteProvider provider) throws Exception {
    ElfHeader header = new ElfHeader(provider, null);
    header.parse();
    for (ElfSectionHeader section : header.getSections()) {
      int type = section.getType();
      if ((type == ElfSectionHeaderConstants.SHT_SYMTAB || type == ElfSectionHeaderConstants.SHT_DYNSYM) &&
          section.isInvalidOffset()) return null;
    }
    ElfDynamicTable dynamic = header.getDynamicTable();
    if (dynamic != null && dynamic.containsDynamicValue(ElfDynamicType.DT_SYMTAB) &&
        header.getDynamicSymbolTable() == null) return null;
    Set<String> names = new HashSet<>();
    for (ElfSymbolTable table : header.getSymbolTables())
      for (ElfSymbol symbol : table.getSymbols()) names.add(symbol.getNameAsString());
    return names;
  }

  private static Set<String> peNames(ByteProvider provider) throws Exception {
    NTHeader header = new PortableExecutable(provider, SectionLayout.FILE).getNTHeader();
    if (header == null) return null;
    Set<String> names = new HashSet<>();
    FileHeader file = header.getFileHeader();
    long records = 0;
    for (DebugCOFFSymbol symbol : file.getSymbols()) {
      names.add(symbol.getName());
      records += 1L + Math.max(0, symbol.getNumberOfAuxSymbols());
    }
    if (file.getPointerToSymbolTable() != 0 && records != file.getNumberOfSymbols()) return null;
    DataDirectory[] directories = header.getOptionalHeader().getDataDirectories();
    if (directories.length <= OptionalHeader.IMAGE_DIRECTORY_ENTRY_EXPORT) return names;
    DataDirectory directory = directories[OptionalHeader.IMAGE_DIRECTORY_ENTRY_EXPORT];
    if (directory == null || directory.getSize() == 0) return names;
    if (!(directory instanceof ExportDataDirectory exports) || !exports.hasParsedCorrectly()) return null;
    long named = 0;
    for (var export : exports.getExports()) {
      if (export.getName().isEmpty()) continue;
      names.add(export.getName());
      named += 1;
    }
    return named == exports.getNumberOfNames() ? names : null;
  }

  private static Set<String> machoNames(ByteProvider provider) throws Exception {
    MachHeader header = new MachHeader(provider).parse();
    Set<String> names = new HashSet<>();
    for (SymbolTableCommand table : header.getLoadCommands(SymbolTableCommand.class))
      table.getSymbols().forEach(symbol -> names.add(symbol.getString()));
    for (DyldInfoCommand info : header.getLoadCommands(DyldInfoCommand.class))
      info.getExportTrie().getExports().forEach(export -> names.add(export.name()));
    for (DyldExportsTrieCommand trie : header.getLoadCommands(DyldExportsTrieCommand.class))
      trie.getExportTrie().getExports().forEach(export -> names.add(export.name()));
    return names;
  }
}
